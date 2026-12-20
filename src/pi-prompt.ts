import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeJson } from './local.js';

interface Settings { promptFile?: string; workspacePrompt?: boolean; complete?: boolean }
interface PromptOptions {
  customPrompt?: string;
  sections: Record<string, string>;
  contextFiles: { path: string; content: string }[];
}

function load(path: string, workspace?: string) {
  try {
    const file = realpathSync(path);
    if (workspace) {
      const local = relative(realpathSync(workspace), file);
      if (isAbsolute(local) || local === '..' || local.startsWith('..' + sep)) return;
    }
    if (!statSync(file).isFile()) return;
    const text = readFileSync(file, 'utf8');
    if (text.trim()) return { file, text };
  } catch { /* Missing or unreadable files have no contribution. */ }
}

export function piPersona(dir: string, cwd: string) {
  let previous: ReturnType<typeof load>;
  let previousPath: string | undefined;
  return (options: PromptOptions) => {
    let config: Settings = {};
    try { config = JSON.parse(readFileSync(join(dir, 'pi-prompt.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const explicit = config.promptFile?.trim();
    const path = explicit ? resolve(cwd, explicit.startsWith('~/') ? join(homedir(), explicit.slice(2)) : explicit) :
      join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'bma3', 'systemprompt.md');
    // Retain the last nonempty fallback only for this particular configured file.
    previous = load(path) ?? (path === previousPath ? previous : undefined);
    previousPath = path;
    const local = !explicit && config.workspacePrompt !== false ? load(join(cwd, 'systemprompt.md'), cwd) : undefined;
    const persona = local ?? previous;
    if (persona) {
      if (config.complete !== false) options.customPrompt = persona.text;
      else options.sections.botmosire_persona = persona.text;
    }
    // Keep Pi's other context files and its per-directory override precedence.
    const names = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
    const workspace = names.map(name => join(cwd, name));
    const index = options.contextFiles.findIndex(f => workspace.includes(f.path));
    const selected = workspace.find(file => statSync(file, { throwIfNoEntry: false })?.isFile());
    const instructions = selected && load(selected, cwd);
    options.contextFiles = options.contextFiles.filter(f => dirname(f.path) !== cwd || !workspace.includes(f.path));
    if (instructions) options.contextFiles.splice(index < 0 ? options.contextFiles.length : index, 0,
      { path: selected!, content: instructions.text });
    const describe = (input: ReturnType<typeof load>) => input ? {
      path: input.file, sha256: createHash('sha256').update(input.text).digest('hex'),
    } : null;
    writeJson(join(dir, 'pi-prompt-status.json'), { at: Date.now(), complete: config.complete !== false,
      persona: describe(persona), workspace: describe(instructions || undefined) }, true);
  };
}
