# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development (watch mode)
npm run dev

# Production build
npm run build

# Lint with auto-fix
npm run code:fix
```

There are no automated tests. Output goes to `dist/` (main.js, manifest.json, styles.css).

## What This Project Is

ExcaliBrain is an **Obsidian plugin** that renders an interactive, spatially-organized knowledge graph using Excalidraw as the rendering engine. It depends on two required Obsidian plugins at runtime: **Dataview** (for parsing explicit relationships from frontmatter/inline fields) and **Excalidraw** (for canvas rendering).

The plugin visualizes vault content as a hierarchy: a central node with Parents (north), Children (south), Left Friends (west), Right Friends (east), and Siblings arranged spatially.

## Architecture

### Three-Tier Design

1. **Index Tier** — `src/graph/Pages.ts` maintains a `Map<string, Page>` of all vault content (files, folders, tags, URLs). `Pages` builds the full graph on startup and keeps it updated via Obsidian's metadata cache events.

2. **Relationship Tier** — `src/graph/Page.ts` represents a single node in the graph. Each `Page` tracks its neighbors and relationship types (Parent, Child, LeftFriend, RightFriend, Previous, Next, Hidden). Relationships come from two sources:
   - `RelationType.DEFINED` — explicit Dataview fields mapped via the user's ontology settings
   - `RelationType.INFERRED` — auto-derived from Obsidian wikilinks

3. **Visualization Tier** — `src/Scene.ts` orchestrates the Excalidraw canvas. `src/graph/Node.ts` and `src/graph/Link.ts` are visual wrappers around Excalidraw elements. `src/graph/Layout.ts` computes the spatial grid positions.

### Key Files

| File | Role |
|------|------|
| `src/excalibrain-main.ts` | Plugin entry point; dependency checks, lifecycle, command registration |
| `src/Scene.ts` | Central orchestrator; initializes canvas, triggers re-renders, manages leaf |
| `src/graph/Pages.ts` | Full vault index; builds and maintains Page map |
| `src/graph/Page.ts` | Graph node; relationship resolution logic |
| `src/graph/Node.ts` | Excalidraw visual for a Page; applies `NodeStyle` |
| `src/graph/Link.ts` / `Links.ts` | Excalidraw visual for edges; applies `LinkStyle` |
| `src/graph/Layout.ts` | Grid-based spatial positioning algorithm |
| `src/Settings.ts` | 80+ settings; `ExcaliBrainSettings` interface + settings tab UI |
| `src/Types.ts` | All shared types: `Relation`, `NodeStyle`, `LinkStyle`, `Hierarchy`, etc. |
| `src/constants/constants.ts` | Default styles and hierarchy definitions |
| `src/utils/dataview.ts` | Parses Dataview fields to extract explicit relationships |
| `src/Components/ToolsPanel.ts` | In-graph UI controls (filters, navigation) |
| `src/lang/locale/` | i18n strings for 26 languages |

### Settings / Styling System

- `NodeStyle` and `LinkStyle` types control all visual properties.
- Styles cascade: base → node-type-specific (folder, tag, URL, etc.) → tag-specific overrides.
- The `Hierarchy` type maps Dataview field names to relationship directions.
- All defaults live in `src/constants/constants.ts`.

### Plugin Lifecycle

1. `onload()` in `excalibrain-main.ts` validates Dataview and Excalidraw dependencies.
2. On `layout-ready`, initializes the Dataview API and builds the `Pages` index.
3. `Scene` attaches to an Excalidraw leaf and renders the graph.
4. File/metadata change events trigger index updates and scene re-renders.

## Tech Stack

- **Language**: TypeScript (target ES2022)
- **Build**: Rollup 2 + Terser (primary); `esbuild.config.mjs` is present but not the main config
- **Linting**: ESLint + `@typescript-eslint` + Prettier (`npm run code:fix` enforces zero warnings)
- **Runtime environment**: Obsidian (browser-like), no Node.js APIs at runtime
- **Output format**: CommonJS (`dist/main.js`)
