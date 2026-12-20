import { createConnection } from 'node:net';

// This stdio relay has no storage, model or project API. Keep the MCP client
// paused until the Host has matched the launching process and consumed the ticket.
const { EXTENSOR_PIPE: pipe, EXTENSOR_TICKET: ticket } = process.env;
delete process.env.EXTENSOR_TICKET;
delete process.env.EXTENSOR_PIPE;
if (process.platform === 'win32' && pipe && ticket &&
    /^\\\\\.\\pipe\\extensor-[a-f0-9-]{36}$/.test(pipe) && /^[a-f0-9-]{36}$/.test(ticket)) {
  const socket = createConnection(pipe);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => { process.stdin.destroy(); });
  process.stdout.on('error', () => socket.destroy());
  process.stdin.on('error', () => socket.destroy());
  socket.once('connect', () => socket.write(JSON.stringify({ ticket, pid: process.ppid }) + '\n'));
  let handshake = '';
  function receive(chunk: Buffer) {
    handshake += chunk.toString('latin1');
    if (!'ready\n'.startsWith(handshake)) { socket.destroy(); return; }
    if (handshake !== 'ready\n') return;
    socket.off('data', receive);
    socket.pipe(process.stdout);
    process.stdin.pipe(socket);
  }
  socket.on('data', receive);
}
