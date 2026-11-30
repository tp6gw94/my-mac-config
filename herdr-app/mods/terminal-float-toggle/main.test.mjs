import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const source = await readFile(new URL("./main.js", import.meta.url), "utf8");

async function app({ split = false, popup = false } = {}) {
  const session = { address: "t1", buffer: "unsaved" };
  const shell = { address: "t2" };
  const tabs = [{ id: "original", panes: popup ? [shell] : split ? [session, shell] : [session] }];
  let active = tabs[0];
  let overlay = popup ? session : null;
  let send;
  let handled;
  const id = (tab, pane) => `${tab.id}/${pane.address ?? pane.mod}`;
  const paneFacts = () => tabs.flatMap((tab) => tab.panes.map((pane) => ({
    tab: tab.id, pane: id(tab, pane), terminal: pane.address ?? null, mod: pane.mod,
  })));
  const context = createContext();
  const mod = new SourceTextModule(source, { context });
  const modules = {
    "gpui-kit": { View: class {}, div: () => ({}) },
    herdr: {
      checking: () => false,
      focused() {
        const current = active.panes[0];
        return {
          space: "workspace", tab: active.id, terminal: overlay?.address ?? current.address,
          pane: overlay ? null : id(active, current),
        };
      },
      nextCommand() {
        handled?.();
        return new Promise((resolve) => { send = resolve; });
      },
      panes: paneFacts,
      spaces: () => [{ id: "workspace", tabs: tabs.map(({ panes, ...tab }) => ({ ...tab, panes: panes.length })) }],
      run(command, args) {
        switch (command) {
          case "tab.new":
            assert.equal(args.focus, false);
            tabs.push({ id: "placeholder", name: args.name, panes: [{ mod: args.mod }] });
            break;
          case "terminal.park":
            assert.equal(args.terminal, session.address);
            setImmediate().then(() => {
              active.panes = active.panes.filter((pane) => pane !== session);
              if (!active.panes.length) tabs.splice(tabs.indexOf(active), 1);
              active = tabs[0];
            });
            break;
          case "terminal.peek":
            assert.equal(args.terminal, session.address);
            assert.ok(!paneFacts().some((pane) => pane.terminal === session.address));
            overlay = session;
            break;
          case "terminal.keep":
            assert.equal(args.terminal, session.address);
            assert.equal(args.place, "tab");
            setImmediate().then(() => {
              active = { id: "docked", panes: [session] };
              tabs.push(active);
            });
            break;
          case "overlay.close":
            assert.equal(active.panes[0], session);
            overlay = null;
            break;
          case "tab.close":
            assert.equal(args.id, "placeholder");
            tabs.splice(tabs.findIndex((tab) => tab.id === args.id), 1);
            break;
          default:
            assert.fail(`Unexpected command: ${command}`);
        }
      },
    },
  };
  await mod.link((name) => {
    const exports = modules[name];
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  await mod.evaluate();
  new mod.namespace.default().init({}, { spawn: (task) => task({ sleep: () => setImmediate() }) });
  return {
    tabs, session, shell,
    floating: () => overlay,
    toggle: () => new Promise((resolve) => { handled = resolve; send("toggle"); }),
  };
}

test("moves only the focused split and returns its running session in a new tab", async () => {
  const { tabs, session, shell, floating, toggle } = await app({ split: true });
  await toggle();
  assert.equal(floating(), session);
  assert.deepEqual(tabs.map((tab) => tab.panes), [[shell]]);

  await toggle();
  assert.equal(floating(), null);
  assert.deepEqual(tabs.map((tab) => tab.panes), [[shell], [session]]);
  assert.equal(tabs[1].panes[0].buffer, "unsaved");
});

test("preserves a workspace when its last pane floats and removes the placeholder after docking", async () => {
  const { tabs, session, floating, toggle } = await app();
  await toggle();
  assert.equal(floating(), session);
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0].name, "Floating: t1");

  await toggle();
  assert.equal(floating(), null);
  assert.deepEqual(tabs.map((tab) => tab.id), ["docked"]);
  assert.equal(tabs[0].panes[0], session);
});

test("adopts an existing terminal popup without replacing it with a new process", async () => {
  const { tabs, session, shell, floating, toggle } = await app({ popup: true });
  await toggle();
  assert.equal(floating(), null);
  assert.deepEqual(tabs.map((tab) => tab.panes), [[shell], [session]]);
  assert.equal(tabs[1].panes[0], session);
});
