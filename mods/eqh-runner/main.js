// Project runner: a side panel page. Configure a command per project, run it in
// a background terminal, follow its output and force-stop it. It follows the
// focused folder; the tab bar's run button sends a start request.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { exec, run, theme, shared, setShared, window, spaces, panes, layout, checking } from "herdr";

const PROJECTS = "runner.projects"; // { [root]: { run, setup } }
const LABEL = "herdr-runner.project"; // only terminals carrying it are ever stopped
const LINES = 200;
const REQUEST = "runner.request"; // { id: Date.now() } from the run button

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const shown = () => {
  const root = layout();
  return !find(root, "panel")?.hidden && find(root, "panel-body")?.active === "runner";
};

// The folder of the active space's focused pane, as the tab bar picks it.
function activeFolder() {
  const space = spaces().find((s) => s.active);
  if (!space || space.machine) return { remote: Boolean(space?.machine), cwd: null };
  const tabs = new Set(space.tabs.map((tab) => tab.id));
  const cwd = panes().find((p) => p.focused && tabs.has(p.tab))?.cwd
    ?? panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd ?? space.folder;
  return { remote: false, cwd };
}

// Must match the normalization in the tab bar's run button.
const norm = (path) => {
  const p = (path ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:/.test(p) ? p.toLowerCase() : p;
};

async function hcJson(args) {
  const r = await exec("hc", args);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || `hc exited with ${r.code}`);
  return JSON.parse(r.stdout);
}

const listed = async (root, all) =>
  (await hcJson(["ls", ...(all ? ["--all"] : []), "--json", "--label", `${LABEL}=${root}`])).terminals ?? [];

export default class Runner extends View {
  init(_props, cx) {
    this.root = null;
    this.mode = "loading"; // loading | form | panel
    this.address = null;
    this.info = null; // `hc get` of the terminal
    this.lines = [];
    this.error = null;
    this.busy = false;
    this.polling = false;
    this.cwd = undefined;
    this.request = 0;
    this.seq = 0; // drops the answers of a project that is no longer shown
    this.scroll = ScrollHandle.new();
    this.setup = this.field(cx);
    this.command = this.field(cx);
    cx.timer.every(1000, (cx) => this.poll(cx));
  }

  field(cx) {
    const input = InputState.new({ value: "" });
    input.on("submit", (_e, cx) => this.save(cx));
    input.on("change", (_e, cx) => cx.notify());
    return input;
  }

  get config() {
    return (shared(PROJECTS) ?? {})[this.root];
  }

  get live() {
    return this.info?.state === "live";
  }

  // Loads the focused folder's project; a fresh run request also starts it.
  follow(cx) {
    const { cwd } = activeFolder();
    const request = shared(REQUEST);
    const asked = Boolean(request) && request.id !== this.request && Date.now() - request.id < 5000;
    if (!cwd || (cwd === this.cwd && !asked)) return;
    this.cwd = cwd;
    if (asked) this.request = request.id;
    cx.spawn(async (cx) => {
      await this.load(cwd, asked);
      cx.notify();
    });
  }

  // The project is the git repository, else the configured folder holding cwd, else cwd.
  async load(cwd, asked) {
    const seq = ++this.seq;
    try {
      const git = await exec("git", ["-C", cwd, "rev-parse", "--show-toplevel"]).catch(() => null);
      const here = norm(cwd);
      const known = Object.keys(shared(PROJECTS) ?? {})
        .filter((k) => here === k || here.startsWith(`${k}/`))
        .sort((a, b) => b.length - a.length)[0];
      const dir = git?.code === 0 ? git.stdout.trim() : cwd;
      const root = git?.code === 0 ? norm(dir) : known ?? here;
      const all = await listed(root, true);
      if (seq !== this.seq) return;
      if (root !== this.root) {
        this.root = root;
        this.dir = dir; // as spelled on disk: some tools break on a lowercased path
        this.address = this.info = this.error = null;
        this.lines = [];
        this.mode = "loading";
      } else if (this.mode === "form" && !asked) {
        return; // keep what is being typed
      }
      const last = all.find((t) => t.state === "live") ?? all[all.length - 1];
      this.address = last?.address ?? null;
      if (!this.config && !last) return this.edit(asked);
      this.mode = "panel";
      if (asked && last?.state !== "live" && this.config) await this.start();
      else await this.refresh();
    } catch (e) {
      this.error = String(e?.message ?? e);
      this.mode = "panel";
    }
  }

  // focus: only on an explicit action, so switching spaces never takes the keyboard.
  edit(focus) {
    this.setup.set_value(this.config?.setup ?? "");
    this.command.set_value(this.config?.run ?? "");
    this.mode = "form";
    if (focus) this.command.focus();
  }

  save(cx) {
    const command = this.command.value().trim();
    if (!command || this.busy) return;
    setShared(PROJECTS, { ...(shared(PROJECTS) ?? {}), [this.root]: { run: command, setup: this.setup.value().trim() } });
    this.mode = "panel";
    this.command.blur();
    this.setup.blur();
    if (!this.live) this.act(cx, () => this.start());
    cx.notify();
  }

  act(cx, work) {
    if (this.busy) return;
    this.busy = true;
    this.error = null;
    cx.spawn(async (cx) => {
      try {
        await work();
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  async start() {
    const root = this.root, dir = this.dir, config = this.config;
    if (!config) return;
    const all = await listed(root, true);
    const running = all.find((t) => t.state === "live");
    if (running) {
      this.address = running.address;
      return this.refresh();
    }
    for (const t of all) await exec("hc", ["rm", t.address]);
    // The setup step must succeed before the project starts.
    const script = config.setup ? `${config.setup} && ${config.run}` : config.run;
    const shell = window()?.platform === "windows" ? ["cmd", "/d", "/s", "/c", script] : ["sh", "-c", script];
    if (root === this.root) {
      this.lines = [];
      this.info = null;
    }
    const started = await hcJson(["run", "--bg", "--json", "--no-parent", "--cwd", dir, "--label", `${LABEL}=${root}`, "--", ...shell]);
    if (root !== this.root) return;
    this.address = started.address;
    await this.refresh();
  }

  // Force-stops every terminal this mod started for this project, and nothing else.
  async stop() {
    for (const t of await listed(this.root, false)) {
      const r = await exec("hc", ["kill", t.address]);
      if (r.code !== 0) throw new Error(r.stderr?.trim() || `Could not stop ${t.address}`);
    }
    await this.refresh();
  }

  async refresh() {
    if (!this.address) return;
    const address = this.address;
    const info = await hcJson(["get", address, "--json"]);
    const out = await exec("hc", ["read", address, "--lines", String(LINES)]);
    if (address !== this.address) return;
    this.info = info;
    const lines = out.stdout.replace(/\s+$/, "").split(/\r?\n/);
    if (lines.join("\n") !== this.lines.join("\n")) {
      this.lines = lines;
      this.scroll.scroll_to_item(lines.length - 1);
    }
  }

  poll(cx) {
    if (this.polling || this.busy || this.mode !== "panel" || !this.live || !shown()) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        await this.refresh();
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.polling = false;
      cx.notify();
    });
  }

  button(t, id, text, look, action) {
    const bg = look === "primary" ? t.solid : look === "danger" ? t.blocked : t.raised;
    const fg = look === "primary" ? t.solid_foreground : look === "danger" ? t.background : t.foreground;
    return h_flex().id(id).h(30).px(12).flex_none().items_center().rounded(7).border_1().border_color(t.input)
      .bg(bg).text_color(fg).text_size(12).cursor_pointer().hover((s) => s.opacity(0.85))
      .on_click((_e, cx) => action(cx)).child(text);
  }

  form(t) {
    const label = (text) => div().pt(14).pb(6).text_size(11.5).text_color(t.dim).child(text);
    const input = (state) => Input.new(state).h(34).px(10).rounded(8).border_1().border_color(t.input)
      .bg(t.background).text_size(12).text_color(t.foreground);
    return v_flex().flex_1().min_h(0)
      .child(label("Setup command (optional, runs before every start, e.g. pnpm install)"))
      .child(input(this.setup))
      .child(label("Run command (e.g. pnpm dev)"))
      .child(input(this.command))
      .child(div().flex_1())
      .child(h_flex().gap(8).justify_end()
        .when(Boolean(this.config), (el) => el.child(this.button(t, "cancel", "Cancel", "plain", (cx) => { this.mode = "panel"; cx.notify(); })))
        .child(this.button(t, "save", this.live ? "Save" : "Save and run", "primary", (cx) => this.save(cx))));
  }

  panel(t) {
    const failed = this.info?.state === "finished" && this.info.reason !== "killed" && this.info.exit_code !== 0;
    const status = this.busy ? "Working…" : this.live ? "Running"
      : this.info?.reason === "killed" ? "Stopped"
      : this.info ? `Exited (code ${this.info.exit_code ?? "?"})` : "Not running";
    const color = this.live ? t.ansi2 : failed ? t.blocked : t.muted;
    return v_flex().flex_1().min_h(0).gap(10)
      .child(h_flex().pt(10).gap(8).items_center()
        .child(div().size(8).rounded(4).bg(color))
        .child(div().text_size(12.5).text_color(color).child(status))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(this.config?.run ?? "")))
      .when(Boolean(this.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("runner-log").flex_1().min_h(0).p(10).rounded(8).border_1().border_color(t.border).bg(t.background)
        .text_size(11.5).text_color(t.foreground).overflow_y_scrollbar().track_scroll(this.scroll)
        .children(this.lines.map((line) => div().flex_none().child(line || " "))))
      .child(h_flex().gap(8).justify_end()
        .when(Boolean(this.config), (el) => el.child(this.button(t, "edit", "Configure", "plain", (cx) => { this.edit(true); cx.notify(); })))
        .when(this.live, (el) => el.child(this.button(t, "terminal", "Open terminal", "plain", () => {
          run("terminal.peek", { terminal: this.address });
        })))
        .when(this.live, (el) => el.child(this.button(t, "stop", "Stop", "danger", (cx) => this.act(cx, () => this.stop()))))
        .when(!this.live && Boolean(this.config), (el) => el.child(this.button(t, "run", "Run", "primary", (cx) => this.act(cx, () => this.start())))));
  }

  render(cx) {
    const t = theme();
    const { remote } = activeFolder();
    if (!checking() && shown() && !remote) this.follow(cx);
    if (remote) return div().size_full().p(12).bg(t.background).text_size(12).text_color(t.muted)
      .child("The project runner only works in local spaces.");
    return v_flex().id("runner").size_full().min_h(0).p(12).bg(t.background).text_color(t.foreground)
      .child(h_flex().gap(10).items_center()
        .child(div().flex_none().text_size(15).font_semibold().child("Project runner"))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(this.root ?? "")))
      .child(this.mode === "form" ? this.form(t) : this.mode === "panel" ? this.panel(t)
        : div().pt(14).text_size(12).text_color(t.muted).child("Loading…"));
  }
}
