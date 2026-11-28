const NodeMediaServer = require('node-media-server');
// node-media-server v4 guarda la config y las sesiones en un contexto global y no trae stop()
const Context = require('node-media-server/src/core/context.js');
const nmsLogger = require('node-media-server/src/core/logger.js');

let nms = null;
let retryTimer = null;

function startRtmpServer(port = 1935) {
    if (nms) {
        // Cambio de puerto: reutilizamos la instancia y sólo movemos el listener TCP
        stopListener();
        clearTimeout(retryTimer);
        Context.config.rtmp.port = port;
        nms.rtmpServer.tcpServer.listen(port);
    } else {
        // v4 sólo usa bind y rtmp.port (chunk_size, gop_cache, ping... ya no existen).
        // Sin bloque http: no levantamos el servidor HTTP-FLV en el 8000, que no se usa.
        nms = new NodeMediaServer({ rtmp: { port } });
        nmsLogger.level = 'warn'; // El constructor lo pone en debug: un log por paquete de control
        // Puerto ocupado (otro servidor RTMP, una instancia anterior...): sin este manejador el
        // 'error' no capturado tumba todo el servidor, SRT incluido. Avisamos y reintentamos.
        nms.rtmpServer.tcpServer.on('error', (err) => {
            console.error(`[RTMP] No se puede escuchar en el puerto ${Context.config.rtmp.port}: ${err.code || err.message}. Reintento en 10 s; SRT y el panel siguen funcionando.`);
            clearTimeout(retryTimer);
            retryTimer = setTimeout(() => {
                try { nms.rtmpServer.tcpServer.listen(Context.config.rtmp.port); } catch (e) {}
            }, 10000);
        });
        // Sólo cuando escucha de verdad (también tras un reintento o un cambio de puerto)
        nms.rtmpServer.tcpServer.on('listening', () => {
            console.log(`[RTMP] TSST Local Engine corriendo en puerto ${Context.config.rtmp.port}`);
        });
        nms.run();
    }
}

function stopListener() {
    try { nms.rtmpServer.tcpServer.close(); } catch (e) {}
    // Cerrar las sesiones abiertas para que publicadores y lectores reconecten al puerto nuevo
    for (const session of Context.sessions.values()) {
        try { if (session.socket) session.socket.destroy(); } catch (e) {}
    }
}

function restartRtmpServer(newPort) {
    startRtmpServer(newPort);
}

// "::ffff:192.168.1.20:51234" -> "192.168.1.20"
function cleanIp(ip) {
    let s = String(ip || '');
    const i = s.lastIndexOf(':');
    if (i > 0 && /^\d+$/.test(s.slice(i + 1))) s = s.slice(0, i);
    return s.replace(/^::ffff:/, '');
}

// Reproductores conectados a cada stream (vMix, VLC, OBS... tirando de rtmp://servidor/out/clave)
function viewers(streamPath) {
    const b = Context.broadcasts.get(streamPath);
    if (!b) return [];
    return [...b.subscribers.values()].map(s => ({ ip: cleanIp(s.ip), since: s.createTime, bytes: s.outBytes || 0 }));
}

// node-media-server escribe en cada socket sin mirar si el otro lado lee: un reproductor
// colgado (PC dormido, red caída sin cerrar el TCP) hace que Node acumule en RAM todo lo que
// no se le puede enviar. Se corta la sesión si su cola pasa del tope en dos revisiones seguidas
// (un lector nuevo recibe el GOP de golpe y puede superarlo un instante).
const SEND_QUEUE_LIMIT = 64 * 1024 * 1024;
const over = new Map(); // id de sesión -> revisiones seguidas por encima del tope
setInterval(() => {
    for (const [id, session] of Context.sessions) {
        const queued = (session.socket && session.socket.writableLength) || 0;
        if (queued <= SEND_QUEUE_LIMIT) { over.delete(id); continue; }
        const n = (over.get(id) || 0) + 1;
        over.set(id, n);
        if (n >= 2) {
            console.warn(`[RTMP] Cerrada la sesión ${session.streamPath || id} de ${cleanIp(session.ip)}: no lee (${Math.round(queued / 1048576)} MB sin enviar)`);
            over.delete(id);
            try { session.socket.destroy(); } catch (e) {}
        }
    }
    for (const id of over.keys()) if (!Context.sessions.has(id)) over.delete(id);
}, 5000).unref();

// Para /metrics: cuántas sesiones RTMP hay y cuántos bytes esperan en sus sockets
function stats() {
    let sendQueueBytes = 0;
    for (const session of Context.sessions.values()) {
        sendQueueBytes += (session.socket && session.socket.writableLength) || 0;
    }
    return { sessions: Context.sessions.size, broadcasts: Context.broadcasts.size, sendQueueBytes };
}

module.exports = {
    startRtmpServer,
    restartRtmpServer,
    viewers,
    stats
};
