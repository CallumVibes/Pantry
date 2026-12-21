/*
 * A Nostr relay, just enough of one to test against.
 *
 * No dependencies: Node has a WebSocket client but no server, so the RFC 6455
 * handshake and framing are done here. That keeps `tests/` dependency-free,
 * like the rest of the suite.
 *
 * It speaks the part of the protocol Pantry uses -- EVENT, REQ, CLOSE -- and
 * nothing else. Being in-process is the point: tests can read exactly what the
 * relay was handed, drop the connection at a chosen moment, and run in a
 * second without touching anyone else's infrastructure.
 *
 *   const relay = await startMockRelay();
 *   relay.url            // ws://127.0.0.1:<port>
 *   relay.events         // every event received, in order
 *   relay.stored         // current replaceable state, keyed pubkey:kind:d
 *   relay.setOffline(true)
 *   await relay.close()
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function accept(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/* ---- framing ----------------------------------------------------------- */
function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const n = payload.length;
  let header;
  if (n < 126) {
    header = Buffer.from([0x81, n]);
  } else if (n < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(n, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([header, payload]);
}

/* Pulls whole frames out of a growing buffer. Returns [messages, rest]. */
function decodeFrames(buf) {
  const out = [];
  for (;;) {
    if (buf.length < 2) break;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); off = 10; }
    const maskKey = masked ? buf.subarray(off, off + 4) : null;
    if (masked) off += 4;
    if (buf.length < off + len) break;                  // frame not all here yet
    const body = Buffer.from(buf.subarray(off, off + len));
    if (masked) for (let i = 0; i < body.length; i++) body[i] ^= maskKey[i % 4];
    buf = buf.subarray(off + len);
    if (opcode === 0x8) { out.push({ close: true }); break; }
    if (opcode === 0x1) out.push({ text: body.toString('utf8') });
    // ping/pong and continuation frames are not needed by these tests
  }
  return [out, buf];
}

/* ---- the relay --------------------------------------------------------- */
export async function startMockRelay({ port = 0 } = {}) {
  const events = [];                 // everything received, in order
  const stored = new Map();          // pubkey:kind:d -> newest event
  const sockets = new Set();
  const subs = new Map();            // socket -> Map(subId -> filter)
  let offline = false;
  let rejectNext = null;             // { reason } -> reject the next EVENT

  const keyOf = (ev) => {
    const d = (ev.tags.find((t) => t[0] === 'd') || [])[1] ?? '';
    return `${ev.pubkey}:${ev.kind}:${d}`;
  };
  const matches = (ev, f) => {
    if (f.kinds && !f.kinds.includes(ev.kind)) return false;
    if (f.authors && !f.authors.includes(ev.pubkey)) return false;
    for (const [k, want] of Object.entries(f)) {
      if (!k.startsWith('#')) continue;
      const tag = k.slice(1);
      const have = ev.tags.filter((t) => t[0] === tag).map((t) => t[1]);
      if (!have.some((v) => want.includes(v))) return false;
    }
    return true;
  };

  const server = createServer((_, res) => { res.writeHead(404); res.end(); });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
      + 'Connection: Upgrade\r\nSec-WebSocket-Accept: ' + accept(key) + '\r\n\r\n');
    sockets.add(socket); subs.set(socket, new Map());
    const send = (msg) => { if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(msg))); };
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let msgs; [msgs, buf] = decodeFrames(buf);
      for (const m of msgs) {
        if (m.close) { socket.end(); return; }
        if (offline) return;
        let d; try { d = JSON.parse(m.text); } catch { continue; }

        if (d[0] === 'EVENT') {
          const ev = d[1];
          events.push(ev);
          if (rejectNext) { const r = rejectNext; rejectNext = null; send(['OK', ev.id, false, r.reason]); continue; }
          const k = keyOf(ev);
          const cur = stored.get(k);
          // Parameterised replaceable: newest wins, ties broken by lowest id.
          if (!cur || ev.created_at > cur.created_at
              || (ev.created_at === cur.created_at && ev.id < cur.id)) stored.set(k, ev);
          send(['OK', ev.id, true, '']);
          for (const [sock, subMap] of subs) {           // fan out to subscribers
            if (sock === socket || sock.destroyed) continue;
            for (const [sid, f] of subMap) if (matches(ev, f)) {
              sock.write(encodeFrame(JSON.stringify(['EVENT', sid, ev])));
            }
          }
          continue;
        }
        if (d[0] === 'REQ') {
          const [, sid, ...filters] = d;
          subs.get(socket).set(sid, filters[0] || {});
          for (const ev of stored.values())
            if (filters.some((f) => matches(ev, f))) send(['EVENT', sid, ev]);
          send(['EOSE', sid]);
          continue;
        }
        if (d[0] === 'CLOSE') subs.get(socket).delete(d[1]);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => { sockets.delete(socket); subs.delete(socket); });
  });

  await new Promise((r) => server.listen(port, '127.0.0.1', r));

  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    events,
    get stored() { return new Map(stored); },
    /** Newest event for a pubkey, or undefined. */
    latestFor(pubkey) {
      return [...stored.values()].filter((e) => e.pubkey === pubkey)
        .sort((a, b) => b.created_at - a.created_at)[0];
    },
    /** Stop answering, without closing sockets -- a relay that has gone dark. */
    setOffline(v) { offline = v; },
    /** Make the next EVENT be refused, e.g. to stand in for an oversized one. */
    rejectNextEvent(reason = 'blocked: too large') { rejectNext = { reason }; },
    dropConnections() { for (const s of sockets) s.destroy(); },
    reset() { events.length = 0; stored.clear(); },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}
