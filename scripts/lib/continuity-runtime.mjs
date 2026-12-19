import fs from 'node:fs';
import path from 'node:path';

// Recordings can target a compiled runtime from before the conversation directory existed.
export function conversationPaths(stage) {
  const gateway = path.join(stage, 'packages/cli/dist/gateway');
  const dir = path.join(gateway, 'conversation');
  if (fs.existsSync(path.join(dir, 'history.js'))) {
    return { history: path.join(dir, 'history.js'), taskCard: path.join(dir, 'task-card.js') };
  }
  return { history: path.join(gateway, 'conversation-history.js'), taskCard: path.join(gateway, 'task-card.js') };
}
