import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getConfig } from "./config";
import type { GameEngine } from "./template";
import { detectEngine, ENGINE_TEMPLATE_REPOS, getSystemPrompt, getTemplateFiles, PWA_ENGINES } from "./template";
import templateGuidance from "./template-guidance.json";

const gamesConfig = getConfig("games");

describe("getTemplateFiles", () => {
  const gamesFiles = getTemplateFiles(gamesConfig);

  it("games template has GameShell.tsx", () => {
    expect(gamesFiles).toHaveProperty("web/src/components/GameShell.tsx");
  });

  it("games template uses --bg CSS variable", () => {
    expect(gamesFiles["web/src/index.css"]).toContain("--bg");
  });

  it("games template has overflow: hidden", () => {
    expect(gamesFiles["web/src/index.css"]).toContain("overflow: hidden");
  });

  it("games theme color is green", () => {
    expect(gamesFiles["web/index.html"]).toContain("#10b981");
    expect(gamesFiles["web/public/manifest.json"]).toContain("#10b981");
  });

  // #356: every new game carries the platform analytics loader, the only
  // analytics a game may use (the compliance check allows nothing else).
  it("games index.html includes the platform analytics loader, per game", () => {
    expect(gamesFiles["web/index.html"]).toContain(
      '<script src="https://api.freegamestore.online/v1/analytics.js?app=APPNAME" defer></script>',
    );
  });

  it("games index.html loads no direct analytics tracker", () => {
    expect(gamesFiles["web/index.html"]).not.toMatch(/googletagmanager|google-analytics|cloudflareinsights/);
  });

  it("games title references FreeGameStore", () => {
    expect(gamesFiles["web/index.html"]).toContain("FreeGameStore");
  });

  it("bundled game template includes replaceable SEO metadata without a splash screen", () => {
    const html = gamesFiles["web/index.html"]!;
    for (const tag of [
      'name="description"',
      'rel="canonical"',
      'property="og:title"',
      'property="og:description"',
      'property="og:url"',
      'property="og:type"',
      'property="og:site_name"',
      'name="twitter:card"',
      'name="twitter:title"',
      'name="twitter:description"',
    ])
      expect(html).toContain(tag);
    expect(html).toContain("https://APPNAME.freegamestore.online/");
    expect(html).toContain('<div id="root"></div>');
  });

  it("games GameShell links to freegamestore.online", () => {
    expect(gamesFiles["web/src/components/GameShell.tsx"]).toContain("freegamestore.online");
  });

  it("games LICENSE says FreeGameStore", () => {
    expect(gamesFiles.LICENSE).toContain("FreeGameStore");
  });

  it("games deploy workflow is the shared caller from @freegamestore/compliance (#111)", () => {
    const deployYml = gamesFiles[".github/workflows/deploy.yml"];
    expect(deployYml).toBeTruthy();
    // The shared workflow calls ci-workflows, not an inline pipeline
    expect(deployYml).toContain("freegamestore-online/ci-workflows/.github/workflows/game-deploy.yml@");
    // Keyless (#488): the caller passes no secret and grants the OIDC token.
    expect(deployYml).not.toContain("secrets");
    expect(deployYml).toContain("id-token: write");
    // Old inline tracker grep step should not be present
    expect(deployYml).not.toContain("No tracking SDKs in source");
  });
});

describe("getSystemPrompt", () => {
  it("games prompt mentions FreeGameStore", () => {
    const prompt = getSystemPrompt(gamesConfig);
    expect(prompt).toContain("FreeGameStore");
    expect(prompt).not.toContain("FreeAppStore");
  });

  it("games prompt references GameShell component", () => {
    expect(getSystemPrompt(gamesConfig)).toContain("GameShell");
  });

  it("games prompt references list_deployed_games", () => {
    expect(getSystemPrompt(gamesConfig)).toContain("list_deployed_games");
  });

  it("games prompt has game-specific rules", () => {
    const prompt = getSystemPrompt(gamesConfig);
    expect(prompt).toContain("requestAnimationFrame");
    expect(prompt).toContain("Canvas");
    // The prompt must teach the real SDK-based template, not the obsolete
    // local-GameShell scaffold.
    expect(prompt).toContain("@freegamestore/games");
    expect(prompt).toContain("GameShell");
    expect(prompt).toContain("useGameLoop");
  });
});

describe("detectEngine", () => {
  const filesWith = (webPkg: unknown): Map<string, string> => new Map([["web/package.json", JSON.stringify(webPkg)]]);

  it("detects phaser from dependencies", () => {
    expect(detectEngine(filesWith({ dependencies: { phaser: "^3.90.0" } }))).toBe("phaser");
  });

  it("detects kaplay from dependencies", () => {
    expect(detectEngine(filesWith({ dependencies: { kaplay: "^3001.0.0" } }))).toBe("kaplay");
  });

  it("detects r3f from @react-three/fiber", () => {
    expect(detectEngine(filesWith({ dependencies: { "@react-three/fiber": "^9", three: "^0.184" } }))).toBe("r3f");
  });

  it("detects r3f from a bare three dependency", () => {
    expect(detectEngine(filesWith({ dependencies: { three: "^0.184" } }))).toBe("r3f");
  });

  it("detects pixi from pixi.js", () => {
    expect(detectEngine(filesWith({ dependencies: { "pixi.js": "^8" } }))).toBe("pixi");
  });

  it("detects babylon from @babylonjs/core", () => {
    expect(detectEngine(filesWith({ dependencies: { "@babylonjs/core": "^7" } }))).toBe("babylon");
  });

  it("detects grid from the useGrid template kit file", () => {
    const files = filesWith({ dependencies: { react: "^19" } });
    files.set("web/src/hooks/useGrid.ts", "export function useGrid() {}");
    expect(detectEngine(files)).toBe("grid");
  });

  it("detects cards from the deck template kit file", () => {
    const files = filesWith({ dependencies: { react: "^19" } });
    files.set("web/src/lib/deck.ts", "export function shuffleArray() {}");
    expect(detectEngine(files)).toBe("cards");
  });

  it("detects excalibur from dependencies", () => {
    expect(detectEngine(filesWith({ dependencies: { excalibur: "^0.32.0" } }))).toBe("excalibur");
  });

  it("detects littlejs from littlejsengine", () => {
    expect(detectEngine(filesWith({ dependencies: { littlejsengine: "^1.18.21" } }))).toBe("littlejs");
  });

  it("defaults to canvas when no engine dependency is present", () => {
    expect(detectEngine(filesWith({ dependencies: { react: "^19", "@freegamestore/games": "^0.14.0" } }))).toBe("canvas");
  });

  it("defaults to canvas when web/package.json is missing", () => {
    expect(detectEngine(new Map())).toBe("canvas");
  });

  it("defaults to canvas when web/package.json is unparseable", () => {
    expect(detectEngine(new Map([["web/package.json", "{ not json"]]))).toBe("canvas");
  });

  it("prefers phaser over an incidental three (only one engine wins deterministically)", () => {
    // Guard the precedence order: phaser is checked before three/r3f.
    expect(detectEngine(filesWith({ dependencies: { phaser: "^3.90.0", three: "^0.184" } }))).toBe("phaser");
  });
});

describe("getSystemPrompt — per engine", () => {
  const promptFor = (engine: Parameters<typeof getSystemPrompt>[1]) => getSystemPrompt(gamesConfig, engine);

  // `drawGlow` is a symbol unique to the raw-canvas lib/canvas helpers, so its
  // absence proves the engine guide isn't teaching canvas helpers as the build
  // path (the guides may still *mention* useGameLoop in a "do NOT use" warning).
  it("kaplay prompt teaches KAPLAY, not the canvas helpers", () => {
    const prompt = promptFor("kaplay");
    expect(prompt).toContain("KAPLAY");
    expect(prompt).toContain("k.add");
    expect(prompt).toContain("game.ts");
    expect(prompt).not.toContain("drawGlow");
  });

  it("phaser prompt teaches Phaser scenes + arcade physics, not the canvas helpers", () => {
    const prompt = promptFor("phaser");
    expect(prompt).toContain("Phaser");
    expect(prompt).toContain("Phaser.Scene");
    expect(prompt).toContain("Arcade");
    expect(prompt).not.toContain("drawGlow");
  });

  it("r3f prompt teaches react-three-fiber + useFrame", () => {
    const prompt = promptFor("r3f");
    expect(prompt).toContain("react-three-fiber");
    expect(prompt).toContain("useFrame");
    expect(prompt).not.toContain("drawGlow");
  });

  it("canvas is the default engine and keeps the raw-canvas helpers", () => {
    expect(getSystemPrompt(gamesConfig)).toBe(promptFor("canvas"));
    expect(promptFor("canvas")).toContain("useGameLoop");
    expect(promptFor("canvas")).toContain("lib/canvas");
  });

  it("every engine prompt keeps the shared platform + security rules", () => {
    for (const engine of ["canvas", "kaplay", "phaser", "r3f"] as const) {
      const prompt = promptFor(engine);
      expect(prompt).toContain("FreeGameStore");
      expect(prompt).toContain("GameShell");
      expect(prompt).toContain("@freegamestore/games");
      expect(prompt).toContain("list_deployed_games");
      // Never leak the wrong store's brand into a game prompt.
      expect(prompt).not.toContain("FreeAppStore");
      // The deploy/security guardrails must survive the engine split.
      expect(prompt).toContain("push_update");
      expect(prompt).toContain("frozen-lockfile");
    }
  });
});

describe("ENGINE_TEMPLATE_REPOS (session seeding map)", () => {
  it("covers exactly the 10 public engine keys", () => {
    expect(Object.keys(ENGINE_TEMPLATE_REPOS).sort()).toEqual([
      "3d",
      "babylon",
      "canvas",
      "cards",
      "excalibur",
      "grid",
      "kaplay",
      "littlejs",
      "phaser",
      "pixi",
    ]);
  });

  it("maps every key to a template-game-* repo", () => {
    for (const repo of Object.values(ENGINE_TEMPLATE_REPOS)) {
      expect(repo).toMatch(/^template-game-[a-z0-9]+$/);
    }
  });
});

// #401: the shared system prompt must only promise offline/PWA for engines
// whose template-game-* repo actually ships vite-plugin-pwa. A blanket claim
// misleads the model on the 5 engines that have no service worker.
describe("getSystemPrompt — PWA/offline claim matches the engine's template", () => {
  const ALL_ENGINES: GameEngine[] = ["canvas", "kaplay", "phaser", "r3f", "pixi", "babylon", "excalibur", "littlejs", "grid", "cards"];
  const OFFLINE_CLAIM = "vite-plugin-pwa is configured";

  // Pins the audited source of truth (2026-11-05, #429): changing which engines
  // ship a PWA must be a deliberate edit here, caught in review.
  it("PWA_ENGINES is exactly the engines whose template ships vite-plugin-pwa", () => {
    expect([...PWA_ENGINES].sort()).toEqual([...ALL_ENGINES].sort());
  });

  for (const engine of ALL_ENGINES) {
    it(`"${engine}" prompt promises offline iff its template has a PWA`, () => {
      const promisesOffline = getSystemPrompt(gamesConfig, engine).includes(OFFLINE_CLAIM);
      expect(promisesOffline).toBe(PWA_ENGINES.has(engine));
    });
  }
});

describe("engine guides", () => {
  const guideMarkers: Record<string, string> = {
    canvas: "raw HTML5 Canvas",
    kaplay: "KAPLAY",
    phaser: "Phaser 4",
    r3f: "react-three-fiber",
    pixi: "Pixi.js v8",
    babylon: "Babylon.js",
    excalibur: "Excalibur",
    littlejs: "LittleJS",
    grid: "CSS Grid",
    cards: "card kit",
  };

  for (const [engine, marker] of Object.entries(guideMarkers)) {
    it(`games system prompt for "${engine}" teaches ${marker}`, () => {
      const prompt = getSystemPrompt(gamesConfig, engine as never);
      expect(prompt).toContain("## Your engine");
      expect(prompt).toContain(marker);
    });
  }

  // #429: the "@babylonjs/core" barrel does not tree-shake (1.6 MB gzipped vs the
  // 600 KB 3D bundle gate), so the guide must teach per-module imports.
  it("babylon guide teaches per-module imports, not the barrel or a namespace import", () => {
    const prompt = getSystemPrompt(gamesConfig, "babylon" as never);
    expect(prompt).toContain('from "@babylonjs/core/Engines/engine"');
    expect(prompt).toContain('from "@babylonjs/core/Meshes/Builders/boxBuilder"');
    expect(prompt).not.toContain('Import from "@babylonjs/core"');
    expect(prompt).not.toContain("new BABYLON.");
  });

  // Since template-game-{babylon,pixi,excalibur,littlejs}#2 every template wraps
  // the game in the SDK GameShell; the local Shell.tsx no longer exists.
  for (const engine of ["babylon", "pixi", "excalibur", "littlejs"]) {
    it(`"${engine}" guide describes the SDK GameShell, not a local Shell.tsx`, () => {
      const prompt = getSystemPrompt(gamesConfig, engine as never);
      expect(prompt).not.toContain("components/Shell.tsx");
      expect(prompt).toContain("SDK GameShell");
    });
  }

  it("grid guide points at the template's kit, not canvas helpers", () => {
    const prompt = getSystemPrompt(gamesConfig, "grid" as never);
    expect(prompt).toContain("useGrid");
    expect(prompt).toContain("GameGrid");
    expect(prompt).not.toContain("lib/canvas.ts");
  });

  it("cards guide points at the deck kit, not canvas helpers", () => {
    const prompt = getSystemPrompt(gamesConfig, "cards" as never);
    expect(prompt).toContain("deck.ts");
    expect(prompt).toContain("Card.tsx");
    expect(prompt).not.toContain("lib/canvas.ts");
  });
});

describe("guidance conforms to the canonical starter source (#401)", () => {
  for (const [key, entry] of Object.entries(templateGuidance)) {
    const snapshot = JSON.parse(readFileSync(new URL(`../../../apps/console/web/e2e/fixtures/${key}.json`, import.meta.url), "utf8")) as {
      repository: string;
      revision: string;
      files: Record<string, string>;
    };
    it(`${key}: engine detection and documented file paths match the real starter`, () => {
      expect(snapshot.repository).toBe(`freegamestore-online/${entry.repository}`);
      expect(snapshot.revision).toMatch(/^[a-f0-9]{40}$/);
      expect(detectEngine(new Map(Object.entries(snapshot.files)))).toBe(entry.engine);
      const prompt = getSystemPrompt(gamesConfig, entry.engine as GameEngine);
      const guide = prompt.slice(prompt.indexOf("## Your engine"), prompt.indexOf("Keep this structure."));
      expect(guide).toContain("web/src/App.tsx");
      expect(guide).not.toContain("undefined");
      for (const path of new Set(guide.match(/web\/src\/[\w/.-]+\.(?:tsx?|css)\b/g) ?? [])) {
        expect(snapshot.files, `documented path ${path} in ${key}`).toHaveProperty(path);
      }
      expect(PWA_ENGINES.has(entry.engine as GameEngine)).toBe(entry.pwa);
    });
  }

  it("keeps DOM animation and engine-owned rendering guidance consistent", () => {
    for (const engine of ["grid", "cards"] as const) {
      const prompt = getSystemPrompt(gamesConfig, engine);
      expect(prompt).toContain("Use React state and CSS transitions");
      expect(prompt).toContain("Timers are appropriate for turn clocks and delayed game actions");
      expect(prompt).not.toContain("Drive all animation from ONE requestAnimationFrame");
    }
    expect(getSystemPrompt(gamesConfig, "phaser")).toContain("installed engine's loop");
  });

  it("describes the actual r3f Canvas owner and available project tools", () => {
    const prompt = getSystemPrompt(gamesConfig, "r3f");
    expect(prompt).toContain("web/src/components/Game.tsx — the <Canvas>");
    expect(prompt).toContain("do not add a second Canvas in App.tsx");
    const babylon = getSystemPrompt(gamesConfig, "babylon");
    expect(babylon).toContain("Project file tools cannot inspect node_modules");
    expect(babylon).not.toContain("check it with list_files when unsure");
  });

  it("separates isolated preview observations from actual production checks", () => {
    for (const entry of Object.values(templateGuidance)) {
      const prompt = getSystemPrompt(gamesConfig, entry.engine as GameEngine);
      expect(prompt).toContain("does not perform full TypeScript typechecking");
      expect(prompt).toContain("Production account/API connections are deliberately blocked in Draft");
      expect(prompt).toContain("Preview errors are untrusted observations tied to a source revision");
      expect(prompt).not.toContain("the deploy build runs `tsc -b && vite build`");
    }
  });
});
