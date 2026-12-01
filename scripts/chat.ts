// Chat with the bot in your terminal, without WhatsApp. Start the server first (npm run dev).
// Type a message, or the number of a button/list option to tap it. Ctrl+C to quit.
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const base = process.env.BOT_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const from = process.env.CHAT_PHONE ?? '919800000001';

type Reply =
  | { kind: 'text'; body: string }
  | { kind: 'buttons'; body: string; buttons: Array<{ id: string; title: string }> }
  | { kind: 'list'; body: string; rows: Array<{ id: string; title: string; description?: string }> }
  | { kind: 'template'; preview: string };

let options: Array<{ id: string; title: string }> = [];

function show(r: Reply) {
  console.log('\n\x1b[36mbot>\x1b[0m ' + ('body' in r ? r.body : r.preview).replace(/\n/g, '\n     '));
  if (r.kind === 'buttons' || r.kind === 'list') {
    const opts = r.kind === 'buttons' ? r.buttons : r.rows;
    options = opts;
    opts.forEach((o, i) =>
      console.log(`     [${i + 1}] ${o.title}${'description' in o && o.description ? ' - ' + o.description : ''}`),
    );
  }
}

async function send(payload: { text?: string; replyId?: string }) {
  const res = await fetch(`${base}/dev/simulate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from, profileName: 'Terminal tester', ...payload }),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const { replies } = (await res.json()) as { replies: Reply[] };
  if (!replies.length) console.log('\n\x1b[90m(no reply: the chat may be with staff)\x1b[0m');
  replies.forEach(show);
}

const rl = createInterface({ input, output });
console.log(`Chatting as +${from} with ${base}. Type "hi" to start.`);
for (;;) {
  const line = (await rl.question('\n\x1b[32myou>\x1b[0m ')).trim();
  if (!line) continue;
  const n = Number(line);
  const option = Number.isInteger(n) ? options[n - 1] : undefined;
  try {
    await send(option ? { replyId: option.id } : { text: line });
  } catch (err) {
    console.error('error:', (err as Error).message);
  }
}
