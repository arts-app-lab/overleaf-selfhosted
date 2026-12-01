import fsp from "node:fs/promises";
import path from "node:path";
import { HOME_DIR } from "./config.js";
import type { ActiveProject } from "./types.js";

const STATE_FILE = path.join(HOME_DIR, "state.json");

export class ProjectState {
  private active: ActiveProject | null = null;
  private loaded = false;

  constructor(private readonly file: string = STATE_FILE) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const text = await fsp.readFile(this.file, "utf8");
      const parsed = JSON.parse(text) as { active?: ActiveProject };
      this.active = parsed.active ?? null;
    } catch {
      this.active = null;
    }
  }

  async set(project: { id: string; name: string }): Promise<void> {
    this.active = { id: project.id, name: project.name, selectedAt: new Date().toISOString() };
    await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await fsp.writeFile(this.file, JSON.stringify({ active: this.active }, null, 2), {
      mode: 0o600,
    });
  }

  async clear(): Promise<void> {
    this.active = null;
    await fsp.rm(this.file, { force: true });
  }

  get current(): ActiveProject | null {
    return this.active;
  }

  async resolve(explicitId?: string): Promise<string> {
    await this.load();
    if (explicitId) return explicitId;
    if (this.active) return this.active.id;
    throw new Error(
      "No project selected. Call overleaf_select_project first, or pass projectId explicitly.",
    );
  }
}
