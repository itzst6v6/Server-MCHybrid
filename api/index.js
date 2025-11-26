// /api/index.js

import { WebSocketServer } from 'ws';
import { kv } from '@vercel/kv';

// --- CONFIGURATION ---
const SERVER_VERSION = "1.6";
const OPERATOR_PASSWORD = process.env.OPERATOR_PASSWORD || "admin"; // Use environment variable
const WHITELIST_ENABLED = false;

// --- IN-MEMORY DATA STORAGE ---
// These are "global" to the warm serverless function instance.
const clients = new Map();       // Use a Map to store WebSocket clients and their data
const connectedIps = new Map();  // Map nickname to IP
let world_changes = [];          // Array of block changes

// --- PERSISTENT DATA MANAGEMENT (using Vercel KV) ---
const getBannedList = async () => (await kv.get('banned_list')) || {};
const saveBannedList = async (data) => await kv.set('banned_list', data);
const getWhitelist = async () => (await kv.get('whitelist')) || [];

const isBanned = async (ip) => {
    const bannedList = await getBannedList();
    if (!bannedList[ip]) return { banned: false, reason: "" };

    const details = bannedList[ip];
    const expiry = details.time || "perm";
    const reason = details.reason || "";

    if (expiry === "perm") {
        return { banned: true, reason: `Perm-Banned: ${reason}` };
    }

    // time is stored in seconds (Unix timestamp)
    if (Date.now() / 1000 < expiry) {
        const remaining = Math.ceil(expiry - Date.now() / 1000);
        return { banned: true, reason: `Temp-Banned (${remaining}s): ${reason}` };
    } else {
        // Ban expired, remove it
        delete bannedList[ip];
        await saveBannedList(bannedList);
        return { banned: false, reason: "" };
    }
};

// --- HELPER FUNCTIONS ---

/**
 * Sanitizes text to prevent XSS attacks by escaping HTML characters.
 * @param {string} text The input string to sanitize.
 * @returns {string} The sanitized string.
 */
const sanitize = (text) => {
    if (typeof text !== 'string') return '';
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
};


const broadcast = (message, senderSocket = null) => {
    const data = typeof message === 'object' ? JSON.stringify(message) : message;
    for (const [clientSocket, clientData] of clients.entries()) {
        if (clientSocket !== senderSocket && clientSocket.readyState === clientSocket.OPEN) {
            try {
                clientSocket.send(data);
            } catch (err) {
                console.error(`Error broadcasting to client ${clientData.id}:`, err);
            }
        }
    }
};

// --- WEBSOCKET SERVER LOGIC ---
// We create one WebSocket Server instance and reuse it for the lifetime of the serverless function
const wss = new WebSocketServer({ noServer: true });

wss.on('connection', async (ws, req) => {
    // Vercel provides the real IP in this header. This replaces the PROXY protocol logic.
    const clientIp = req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const clientId = Math.floor(1000 + Math.random() * 9000);
    console.log(`[Conn] ${clientIp} connecting...`);

    // Check ban status
    const { banned, reason: banReason } = await isBanned(clientIp);
    if (banned) {
        ws.send(JSON.stringify({ type: "kick", reason: banReason }));
        ws.close();
        return;
    }

    // Check whitelist
    if (WHITELIST_ENABLED) {
        const whitelist = await getWhitelist();
        if (!whitelist.includes(clientIp)) {
            ws.send(JSON.stringify({ type: "kick", reason: "Not Whitelisted" }));
            ws.close();
            return;
        }
    }

    let isInitialized = false;

    ws.on('message', async (message) => {
        try {
            const data = JSON.parse(message);

            // The first message must be the initialization packet
            if (!isInitialized) {
                if (data.version !== SERVER_VERSION) {
                    ws.send(JSON.stringify({ type: "kick", reason: `Version Mismatch! Server: ${SERVER_VERSION}` }));
                    ws.close();
                    return;
                }

                const nickname = sanitize(data.name || `Player${clientId}`); // Sanitize nickname to prevent XSS
                const clientData = {
                    id: clientId,
                    name: nickname,
                    ip: clientIp,
                    pos: { x: 0, y: 10, z: 0 },
                    rot: 0,
                    is_op: false,
                };

                clients.set(ws, clientData);
                connectedIps.set(nickname, clientIp);
                isInitialized = true;

                // Tell the client about itself and the world
                ws.send(JSON.stringify({ type: "init", id: clientId, world_changes }));
                broadcast({ type: "chat", id: 0, msg: `§e${nickname} joined.` });
                
                // Tell the new client about all other players
                for (const [otherClient, otherData] of clients.entries()) {
                    if (otherClient !== ws) {
                        ws.send(JSON.stringify({
                            type: 'player_update',
                            id: otherData.id,
                            pos: otherData.pos,
                            rot: otherData.rot,
                            name: otherData.name,
                        }));
                    }
                }
                return;
            }

            // Regular message handling after initialization
            const clientData = clients.get(ws);
            if (!clientData) return; // Should not happen

            const msgType = data.type;

            switch (msgType) {
                case 'move':
                    clientData.pos = data.pos;
                    clientData.rot = data.rot;
                    broadcast({
                        type: "player_update",
                        id: clientData.id,
                        pos: data.pos,
                        rot: data.rot,
                        name: clientData.name,
                    }, ws);
                    break;

                case 'block_update':
                    world_changes.push({ x: data.x, y: data.y, z: data.z, id: data.id });
                    broadcast(data, ws);
                    break;

                case 'bulk_block_update':
                    const changes = data.changes || [];
                    console.log(`[WorldEdit] ${clientData.name} modified ${changes.length} blocks.`);
                    world_changes.push(...changes);
                    broadcast(data, ws);
                    break;

                case 'chat':
                    const msg = data.msg;
                    if (msg.startsWith('/')) {
                        const [cmd, ...args] = msg.substring(1).split(" ");
                        
                        if (cmd === 'op' && args.length > 0) {
                            if (args[0] === OPERATOR_PASSWORD) {
                                clientData.is_op = true;
                                ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§aYou are now an Operator." }));
                            } else {
                                ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§cIncorrect Password." }));
                            }
                        } else if (clientData.is_op) {
                            if (cmd === 'ban' && args.length > 0) {
                                const target = args[0];
                                const reason = args.slice(1).join(" ") || "Banned";
                                if (connectedIps.has(target)) {
                                    const targetIp = connectedIps.get(target);
                                    const bannedList = await getBannedList();
                                    bannedList[targetIp] = { type: "IpBanned", time: "perm", reason: reason };
                                    await saveBannedList(bannedList);
                                    broadcast({ type: "chat", id: 0, msg: `§c${target} was banned.` });
                                    for (const [targetSocket, targetData] of clients.entries()) {
                                        if (targetData.name === target) {
                                            targetSocket.send(JSON.stringify({ type: "kick", reason: "Server Ban Hammer has spoken."}));
                                            targetSocket.close();
                                            break;
                                        }
                                    }
                                } else {
                                    ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§cPlayer not found." }));
                                }
                            } else if (cmd === 'tempban' && args.length > 1) {
                                const target = args[0];
                                const seconds = parseInt(args[1], 10);
                                if (isNaN(seconds)) {
                                     ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§cInvalid format. /tempban <name> <sec> [reason]" }));
                                     return;
                                }
                                const reason = args.slice(2).join(" ") || "Temp Ban";
                                if (connectedIps.has(target)) {
                                    const targetIp = connectedIps.get(target);
                                    const expiry = Math.floor(Date.now() / 1000) + seconds;
                                    const bannedList = await getBannedList();
                                    bannedList[targetIp] = { type: "IpBanned", time: expiry, reason: reason };
                                    await saveBannedList(bannedList);
                                    broadcast({ type: "chat", id: 0, msg: `§c${target} temp-banned for ${seconds}s.` });
                                } else {
                                    ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§cPlayer not found." }));
                                }
                            }
                        } else {
                             ws.send(JSON.stringify({ type: "chat", id: 0, msg: "§cPermission Denied." }));
                        }
                    } else {
                        // Sanitize the chat message to prevent XSS before broadcasting
                        const sanitizedMsg = sanitize(msg);
                        console.log(`[Chat] ${clientData.name}: ${sanitizedMsg}`);
                        broadcast({ type: "chat", id: clientData.id, msg: `§f<${clientData.name}> ${sanitizedMsg}` });
                    }
                    break;
            }
        } catch (error) {
            console.error('[Error] Invalid message received or processing error:', error);
        }
    });

    ws.on('close', () => {
        const clientData = clients.get(ws);
        if (clientData) {
            clients.delete(ws);
            connectedIps.delete(clientData.name);
            broadcast({ type: "player_leave", id: clientData.id });
            broadcast({ type: "chat", id: 0, msg: `§e${clientData.name} left.` });
            console.log(`[Disconn] ${clientData.name} (${clientIp}) disconnected.`);
        }
    });

    ws.on('error', (error) => {
        console.error(`[Error] WebSocket error for IP ${clientIp}:`, error);
    });
});

// --- VERCEL HTTP HANDLER ---
// This is the entry point for the serverless function.
export default function handler(req, res) {
    // We get the underlying HTTP server from the response object.
    const server = res.socket.server;

    // Check if the upgrade handler has already been attached.
    // This is to prevent attaching it multiple times on a warm function.
    if (!server.listening) {
        console.log("-----------------------------------");
        console.log(`   MCHybrid Server v${SERVER_VERSION} (Node.js/Vercel)`);
        console.log("   Attaching WebSocket upgrade listener...");
        console.log("-----------------------------------");

        server.on('upgrade', (request, socket, head) => {
            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request);
            });
        });

        // Set a flag to know we've attached the listener.
        server.listening = true;
    }
    
    // For regular HTTP requests, we can just end the response.
    // The WebSocket upgrade is handled by the listener above.
    res.end('WebSocket server is running.');
}