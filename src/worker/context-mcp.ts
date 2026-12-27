import { createConnection } from 'node:net';
import { projectClaudeHook } from '../collaboration/adapters/claude-proof';

// A command Hook runs separately for each Claude tool call. Project it before
// crossing the pipe. Never echo the hook, change tool input, or grant permission.
async function reportHook(pipe: string) {
  const token = process.env.EXTENSOR_HOOK_TICKET;
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  if (!session || !token) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 16_384) return;
    chunks.push(chunk);
  }
  const proof = projectClaudeHook(JSON.parse(Buffer.concat(chunks).toString('utf8')), session, process.cwd());
  if (!proof) return;
  const socket = createConnection(pipe);
  socket.on('error', () => socket.destroy()).setTimeout(1500, () => socket.destroy());
  socket.on('connect', () => socket.write(JSON.stringify({ token, proof }) + '\n'));
  socket.on('data', () => socket.destroy());
}


// This stdio relay has no storage, model or project API. Keep the MCP client
// paused until the Host has matched the launching process and consumed the ticket.
const { EXTENSOR_PIPE: pipe, EXTENSOR_TICKET: ticket } = process.env;
delete process.env.EXTENSOR_TICKET;
delete process.env.EXTENSOR_PIPE;
if (process.platform === 'win32' && pipe && ticket &&
    /^\\\\\.\\pipe\\extensor-[a-f0-9-]{36}$/.test(pipe) && /^[a-f0-9-]{36}$/.test(ticket)) {
  if (process.argv[2] === '--claude-hook') {
    void reportHook(pipe).catch(() => {});
  } else {
    relay(pipe, ticket);
  }
}

function relay(pipe: string, ticket: string) {
  delete process.env.EXTENSOR_HOOK_TICKET;
  const claudeSession = process.argv[2] === '--claude-mcp' ? process.env.CLAUDE_CODE_SESSION_ID ?? null : undefined;
  const socket = createConnection(pipe);
  socket.on('error', () => socket.destroy());
  socket.on('close', () => { process.stdin.destroy(); });
  process.stdout.on('error', () => socket.destroy());
  process.stdin.on('error', () => socket.destroy());
  socket.once('connect', () => socket.write(JSON.stringify({ ticket, pid: process.ppid, claudeSession }) + '\n'));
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
