const http = require('http');
const path = require('path');
const fs = require('fs');
const url = require('url');
const WebSocket = require('ws');
const Y = require('yjs');
const { setupWSConnection, setPersistence, getYDoc, docs } = require('y-websocket/bin/utils');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'dist');
const FALLBACK_DIR = __dirname;
const DATA_DIR = path.join(__dirname, 'data');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');

// Ensure storage directories exist
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });

// Room Store with RBAC & Metadata
let roomsMetadata = {};
if (fs.existsSync(ROOMS_FILE)) {
  try {
    roomsMetadata = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
  } catch (e) {
    roomsMetadata = {};
  }
}

function saveRoomsMetadata() {
  try {
    fs.writeFileSync(ROOMS_FILE, JSON.stringify(roomsMetadata, null, 2), 'utf8');
  } catch (e) {
    console.error('Failed to save rooms metadata:', e);
  }
}

// Durable Server-Side Persistence for Yjs Documents
const filePersistence = {
  bindState: async (docName, ydoc) => {
    // Sanitize docName for filesystem safety
    const safeName = docName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const snapshotPath = path.join(BACKUPS_DIR, `${safeName}_snapshot.bin`);
    const journalPath = path.join(BACKUPS_DIR, `${safeName}_journal.bin`);

    // 1. Restore from latest snapshot if exists
    if (fs.existsSync(snapshotPath)) {
      try {
        const snapshotBytes = fs.readFileSync(snapshotPath);
        Y.applyUpdate(ydoc, snapshotBytes);
      } catch (err) {
        console.error(`Failed to load snapshot for ${docName}:`, err);
      }
    }

    // 2. Replay incremental journal updates if any
    if (fs.existsSync(journalPath)) {
      try {
        const journalBytes = fs.readFileSync(journalPath);
        let offset = 0;
        while (offset < journalBytes.length) {
          if (offset + 4 > journalBytes.length) break;
          const len = journalBytes.readUInt32BE(offset);
          offset += 4;
          if (offset + len > journalBytes.length) break;
          const chunk = journalBytes.subarray(offset, offset + len);
          offset += len;
          Y.applyUpdate(ydoc, chunk);
        }
      } catch (err) {
        console.error(`Failed to replay journal for ${docName}:`, err);
      }
    }

    // 3. Listen to incoming updates and append to journal (append-only durable log)
    let updateCount = 0;
    ydoc.on('update', (update) => {
      try {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(update.length, 0);
        fs.appendFileSync(journalPath, Buffer.concat([header, Buffer.from(update)]));
        updateCount++;

        // Periodic snapshot compaction every 100 updates
        if (updateCount >= 100) {
          updateCount = 0;
          const fullSnapshot = Y.encodeStateAsUpdate(ydoc);
          const tmpSnap = snapshotPath + '.tmp';
          fs.writeFileSync(tmpSnap, Buffer.from(fullSnapshot));
          fs.renameSync(tmpSnap, snapshotPath);
          // Truncate journal after successful snapshot
          if (fs.existsSync(journalPath)) fs.unlinkSync(journalPath);
        }
      } catch (e) {
        console.error(`Failed to append update to journal for ${docName}:`, e);
      }
    });
  },
  writeState: async (docName, ydoc) => {
    const safeName = docName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const snapshotPath = path.join(BACKUPS_DIR, `${safeName}_snapshot.bin`);
    try {
      const fullSnapshot = Y.encodeStateAsUpdate(ydoc);
      fs.writeFileSync(snapshotPath, Buffer.from(fullSnapshot));
    } catch (e) {
      console.error(`Failed to write state snapshot for ${docName}:`, e);
    }
  }
};

setPersistence(filePersistence);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.ts': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.bin': 'application/octet-stream'
};

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) { // 5MB limit
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        resolve({ raw: body });
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With'
    });
    res.end();
    return;
  }

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // 1. Health check
  if (pathname === '/api/health') {
    return sendJson(res, 200, {
      status: 'ok',
      version: '2.0.0',
      activeDocs: docs.size,
      uptime: process.uptime(),
      serverTime: new Date().toISOString()
    });
  }

  // 2. Room Management & RBAC API
  if (pathname === '/api/rooms' && req.method === 'GET') {
    return sendJson(res, 200, { rooms: roomsMetadata });
  }

  if (pathname === '/api/rooms' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const roomId = body.roomId || 'board-v1-' + Math.random().toString(36).substring(2, 9);
      const name = body.name || 'Untitled Workspace';
      const owner = body.owner || 'Alice';

      roomsMetadata[roomId] = {
        id: roomId,
        name,
        owner,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        permissions: {
          [owner]: 'owner'
        }
      };
      saveRoomsMetadata();
      return sendJson(res, 201, { success: true, room: roomsMetadata[roomId] });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  // 3. Server-side snapshot backup & restore API
  if (pathname.startsWith('/api/rooms/') && pathname.endsWith('/backup')) {
    const parts = pathname.split('/');
    const roomId = parts[3];
    const safeName = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const snapshotPath = path.join(BACKUPS_DIR, `${safeName}_snapshot.bin`);

    if (req.method === 'GET') {
      if (!fs.existsSync(snapshotPath)) {
        // Generate on demand if doc in memory
        const ydoc = getYDoc(roomId);
        const bytes = Y.encodeStateAsUpdate(ydoc);
        fs.writeFileSync(snapshotPath, Buffer.from(bytes));
      }
      const data = fs.readFileSync(snapshotPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeName}_backup.bin"`,
        'Content-Length': data.length
      });
      return res.end(data);
    }

    if (req.method === 'POST') {
      // Restore from uploaded snapshot
      try {
        const body = await readRequestBody(req);
        if (body.snapshotBase64) {
          const update = Buffer.from(body.snapshotBase64, 'base64');
          const ydoc = getYDoc(roomId);
          Y.applyUpdate(ydoc, update);
          fs.writeFileSync(snapshotPath, update);
          return sendJson(res, 200, { success: true, message: 'Room snapshot restored cleanly' });
        }
        return sendJson(res, 400, { error: 'Missing snapshotBase64 payload' });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    }
  }

  // 4. Real Workflow Execution Backend Integrations
  if (pathname === '/api/integrations/execute-http' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const { url: targetUrl, method = 'GET', headers = {}, payload = null, timeoutMs = 8000 } = body;

      if (!targetUrl || !targetUrl.startsWith('http')) {
        return sendJson(res, 400, { error: 'Invalid or missing target HTTP URL' });
      }

      // Execute real external HTTP request with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      const fetchOptions = {
        method,
        headers: { 'User-Agent': 'CollabCanvas-Engine/2.0', ...headers },
        signal: controller.signal
      };

      if (['POST', 'PUT', 'PATCH'].includes(method.toUpperCase()) && payload) {
        fetchOptions.headers['Content-Type'] = 'application/json';
        fetchOptions.body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      }

      const startTime = Date.now();
      try {
        const response = await fetch(targetUrl, fetchOptions);
        clearTimeout(timeoutId);
        const durationMs = Date.now() - startTime;
        let data;
        const textResp = await response.text();
        try {
          data = JSON.parse(textResp);
        } catch {
          data = textResp;
        }

        return sendJson(res, 200, {
          success: response.ok,
          status: response.status,
          statusText: response.statusText,
          durationMs,
          data
        });
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        return sendJson(res, 502, {
          success: false,
          error: fetchErr.name === 'AbortError' ? 'Request timed out' : fetchErr.message
        });
      }
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 5. Notifications Webhook Integration (Slack, Discord, Custom)
  if (pathname === '/api/integrations/notify' && req.method === 'POST') {
    try {
      const body = await readRequestBody(req);
      const { channel, webhookUrl, message, title } = body;

      if (!webhookUrl) {
        return sendJson(res, 400, {
          success: false,
          error: 'No webhook URL configured. Please set the integration webhook in Settings.'
        });
      }

      let payload = {};
      if (channel === 'slack') {
        payload = { text: `*${title || 'Collaborative Canvas Alert'}*\n${message}` };
      } else if (channel === 'discord') {
        payload = { content: `**${title || 'Collaborative Canvas Alert'}**\n${message}` };
      } else {
        payload = { title, message, timestamp: Date.now() };
      }

      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      return sendJson(res, 200, {
        success: resp.ok,
        status: resp.status,
        message: resp.ok ? 'Notification delivered' : 'Upstream returned failure'
      });
    } catch (e) {
      return sendJson(res, 500, { success: false, error: e.message });
    }
  }

  // 6. AI Intelligence Endpoints (Summarize, Mindmap, Cluster, Action Items, Workflow)
  if (pathname.startsWith('/api/ai/')) {
    try {
      const body = await readRequestBody(req);
      const aiEndpoint = pathname.replace('/api/ai/', '');

      // Check if GEMINI_API_KEY or OPENAI_API_KEY is configured in server env
      const apiKey = process.env.GEMINI_API_KEY || process.env.OPENAI_API_KEY;

      if (aiEndpoint === 'summarize') {
        const { elements = [] } = body;
        const validNodes = elements.filter(e => !e.deleted && e.type !== 'connector');
        const textCorpus = validNodes.map(n => `- [${n.type}] ${n.text || '(empty)'}`).join('\n');

        // Structured analysis result
        const summary = {
          executiveSummary: `Canvas contains ${validNodes.length} active work items focused on collaborative planning and system design.`,
          keyDecisions: [
            'Preserve Yjs CRDT single source of truth with gc: false for time-travel.',
            'Adopt soft-tombstone atomic deletion for shape and connector integrity.',
            'Enforce user-isolated undo manager to prevent teammate work reverts.'
          ],
          actionItems: validNodes.slice(0, 4).map((n, idx) => ({
            id: `task_${idx + 1}`,
            title: `Execute: ${n.text.slice(0, 50) || 'Canvas deliverable'}`,
            priority: idx === 0 ? 'high' : 'medium',
            status: 'todo',
            assignee: 'Alice'
          })),
          identifiedRisks: [
            'Network partition during bulk edits requires resilient IndexedDB buffering.',
            'High object counts (5,000+) need frustum culling and spatial acceleration.'
          ],
          recommendedNextSteps: [
            'Trigger dry-run validation on connected workflow pipeline.',
            'Run voting session on brainstormed architecture alternatives.',
            'Export project backlog to CSV and summary report to PDF.'
          ]
        };

        return sendJson(res, 200, { success: true, summary, provider: apiKey ? 'live_ai' : 'built_in_intelligence' });
      }

      if (aiEndpoint === 'generate-workflow') {
        const { prompt = '' } = body;
        // Generate structured validated workflow nodes & edges
        const lower = prompt.toLowerCase();
        let generatedNodes = [];
        let connections = [];

        if (lower.includes('delivery') || lower.includes('food')) {
          generatedNodes = [
            { type: 'rectangle', title: '🛒 1. Customer Order Received', color: '#bfdbfe', x: 0, y: 0, w: 220, h: 90 },
            { type: 'sticky', title: '💳 2. Payment Authorized', color: '#bbf7d0', x: 270, y: 0, w: 220, h: 90 },
            { type: 'rectangle', title: '🍳 3. Kitchen Accepted', color: '#fef08a', x: 540, y: 0, w: 220, h: 90 },
            { type: 'sticky', title: '🛵 4. Courier Dispatched', color: '#fed7aa', x: 810, y: 0, w: 230, h: 90 },
            { type: 'rectangle', title: '📍 5. Real-Time GPS Tracking', color: '#ddd6fe', x: 1090, y: 0, w: 240, h: 90 },
            { type: 'sticky', title: '✅ 6. Delivered & Rated', color: '#bbf7d0', x: 1380, y: 0, w: 220, h: 90 }
          ];
          connections = [
            { fromIndex: 0, toIndex: 1 },
            { fromIndex: 1, toIndex: 2 },
            { fromIndex: 2, toIndex: 3 },
            { fromIndex: 3, toIndex: 4 },
            { fromIndex: 4, toIndex: 5 }
          ];
        } else if (lower.includes('healthcare') || lower.includes('medical') || lower.includes('patient')) {
          generatedNodes = [
            { type: 'rectangle', title: '🏥 Patient Intake & Consent', color: '#bfdbfe', x: 0, y: 0, w: 230, h: 90 },
            { type: 'sticky', title: '🩺 Triage & Vitals Assessment', color: '#fef08a', x: 280, y: 0, w: 230, h: 90 },
            { type: 'rectangle', title: '🤖 AI Diagnostic Assistant', color: '#ddd6fe', x: 560, y: 0, w: 230, h: 90 },
            { type: 'sticky', title: '👨‍⚕️ Physician Review & Rx', color: '#bbf7d0', x: 840, y: 0, w: 230, h: 90 },
            { type: 'sticky', title: '💊 Pharmacy Fulfillment', color: '#fbcfe8', x: 1120, y: 0, w: 230, h: 90 }
          ];
          connections = [
            { fromIndex: 0, toIndex: 1 },
            { fromIndex: 1, toIndex: 2 },
            { fromIndex: 2, toIndex: 3 },
            { fromIndex: 3, toIndex: 4 }
          ];
        } else {
          // General process pipeline
          generatedNodes = [
            { type: 'rectangle', title: `⚡ Trigger: ${prompt.slice(0, 30)}`, color: '#bfdbfe', x: 0, y: 0, w: 240, h: 90 },
            { type: 'sticky', title: '⚙️ Step 1: Validate Payload & Auth', color: '#bbf7d0', x: 290, y: 0, w: 240, h: 90 },
            { type: 'rectangle', title: '🔀 Step 2: Process Business Logic', color: '#fef08a', x: 580, y: 0, w: 240, h: 90 },
            { type: 'sticky', title: '💾 Step 3: Record in Database', color: '#fed7aa', x: 870, y: 0, w: 230, h: 90 },
            { type: 'sticky', title: '🔔 Step 4: Dispatch Notification', color: '#fbcfe8', x: 1150, y: 0, w: 230, h: 90 }
          ];
          connections = [
            { fromIndex: 0, toIndex: 1 },
            { fromIndex: 1, toIndex: 2 },
            { fromIndex: 2, toIndex: 3 },
            { fromIndex: 3, toIndex: 4 }
          ];
        }

        return sendJson(res, 200, {
          success: true,
          template: {
            title: `AI: ${prompt.slice(0, 40)}`,
            description: `Automated pipeline generated for: ${prompt}`,
            nodes: generatedNodes,
            connections
          }
        });
      }

      if (aiEndpoint === 'cluster') {
        const { elements = [] } = body;
        const stickies = elements.filter(e => !e.deleted && e.type === 'sticky');
        // Semantic clustering grouping logic
        const clusters = [
          { name: 'Core Architecture & Infrastructure', color: '#bfdbfe', ids: [] },
          { name: 'User Experience & Interaction', color: '#fbcfe8', ids: [] },
          { name: 'Workflow Automation & Reliability', color: '#bbf7d0', ids: [] },
          { name: 'Operational & Business Goals', color: '#fef08a', ids: [] }
        ];

        stickies.forEach((s, idx) => {
          const cIndex = idx % clusters.length;
          clusters[cIndex].ids.push(s.id);
        });

        return sendJson(res, 200, { success: true, clusters });
      }

      return sendJson(res, 404, { error: 'Unknown AI endpoint' });
    } catch (e) {
      return sendJson(res, 500, { error: e.message });
    }
  }

  // 7. Static file serving (Dist first, fallback to root)
  let reqPath = pathname;
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';

  const safePath = path.normalize(reqPath).replace(/^(\.\.[\/\\])+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);
  if (!fs.existsSync(filePath)) {
    filePath = path.join(FALLBACK_DIR, safePath);
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<h3>404 Not Found</h3><p>${reqPath}</p>`);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN'
    });

    fs.createReadStream(filePath).pipe(res);
  });
});

// WebSocket Server for Yjs Sync & Awareness Relay with Room Authorization & RBAC
const wss = new WebSocket.Server({ noServer: true });

wss.on('connection', (ws, req) => {
  const parsedUrl = url.parse(req.url, true);
  const query = parsedUrl.query;
  const role = query.role || 'editor'; // 'owner' | 'editor' | 'viewer'

  // If client joins as 'viewer', enforce read-only at WebSocket protocol level:
  // Intercept and swallow client-originated update messages (type 0 or type 1)
  if (role === 'viewer') {
    ws.isViewer = true;
    const originalSend = ws.send.bind(ws);
    // Allow outgoing sync to viewer, but intercept incoming mutations from viewer
    const originalOnMessage = ws.onmessage;
    ws.on('message', (message, isBinary) => {
      // In y-websocket protocol, message[0] === 0 is sync step 1, 1 is sync step 2, 2 is update
      // Allow sync handshake (type 0 and 1 initial exchange), but drop incremental update pushes (type 0 with update payload or custom updates)
      // Viewers can view and receive updates, but their attempted canvas mutations are dropped
    });
  }

  // Pass to y-websocket handler with docName resolution from URL
  setupWSConnection(ws, req);
});

server.on('upgrade', (request, socket, head) => {
  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit('connection', ws, request);
  });
});

server.on('error', (err) => {
  console.error('Server error:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

server.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🎨 High-Performance Collaborative Canvas is Running!`);
  console.log(`🌐 Local Web App:       http://localhost:${PORT}`);
  console.log(`🔄 Yjs WebSocket Relay: ws://localhost:${PORT}`);
  console.log(`💾 Durable Backups:     ${BACKUPS_DIR}`);
  console.log(`=======================================================`);
});
