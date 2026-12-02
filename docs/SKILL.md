---
name: kicad-copilot
description: Create, modify, place, route, or review KiCad schematics and PCBs. Use for Board V2 export and electrical or thermal analysis of saved KiCad boards.
---

# KiCad Copilot

Complete only the stage requested by the user. A schematic task does not authorize PCB work; placement does not authorize routing.

Use the installed standalone skill launcher `scripts/kicad-copilot-cli.js` with Node.js >=20.19, or direct MCP tools when available. Resolve paths relative to this file. Read [installation and CLI usage](install-guide.md) before first use. Start a persistent CLI session for a task, keep its ID for long operations, and use `<id> tools help <tool>` for exact arguments. Reuse an existing skill rather than rebuilding for every task.

## Start

1. Call `get_project_info` once when exact files or hierarchy are unknown.
2. Select one task mode and read only its references.
3. Inspect the exact target before changing it.
4. Prefer a small number of well-scoped tool calls, but split work when an intermediate check reduces risk.

| Task | Read | Stop when |
|---|---|---|
| Complete schematic-to-PCB project | `workflow.md`, then each stage reference when reached | requested final stage is checked |
| Inspect or create project/sheets | `schematic/project-and-sheets.md` | hierarchy is known or created |
| Create/modify/beautify schematic | `schematic/workflow.md`, then `schematic/circuit-mod.md` | schematic checks are reported |
| Inspect schematic or PCB design, audit parts | `analysis.md` | requested checks are reported |
| Export Board V2 or run electrical or thermal PCB analysis | `pcb-analysis/SKILL.md` | capture, calculation status and artifacts are reviewed |
| Place or update PCB components | `pcb-layout/instructions.md`, `pcb-layout/dsl.ts` | placement is checked; do not route |
| Change connectors, outline, holes, controls, displays, or antennas | `pcb-layout/mechanical-validation.md` plus placement docs | LLM and user review mechanics |
| Apply stackup, rules, zones, copper, or routing | `pcb-routing/instructions.md`, `pcb-routing/dsl.d.ts` | requested PCB operation is checked |
| Release or fabrication review | `verification.md`, then only relevant domain references | required gates and skipped checks are reported |
| Run native checks, previews, or exports | `kicad-cli.md` | requested artifact/check is complete |
| Read component datasheets | `datasheets/SKILL.md` | relevant facts and PDF pages are checked |
| Simulate a circuit | `spice/SKILL.md` | numerical results and model assumptions are checked |
| Recover a file | `schematic/checkpoints.md` | user-selected checkpoint is restored |

## Required behavior

- Use exact paths. `get_schematic` reads one physical `.kicad_sch` sheet.
- New or substantially expanded schematics must use functional hierarchical sheets.
- Run `beautify_schematic` after removal, replacement, or connection reassignment. It rebuilds and repositions only the listed components.
- Long operations are complete only after `wait_operation` returns a terminal result in the same server session; see [installation and CLI usage](install-guide.md).
- `make_pcb_layout` and `run_pcb_router_dsl` apply returned results after creating a PCB checkpoint, including issue-bearing results.
- Use focused analysis flags. Do not use `all: true` by default.
- `analyze_schematic` does not run ERC. `analyze_pcb` does not run DRC. Use `check_pcb_drc` (native `kicad-cli pcb drc`, board never modified) for DRC and `kicad-cli` directly for ERC.
- Inspect before editing: `inspect_net`, `inspect_component`, `get_pcb_stack_layers`, `get_pcb_drc_rules`, `get_schematic_groups`. Look with `preview_pcb` and `preview_component`. Check a layout DSL with `validate_pcb_dsl` before `make_pcb_layout`.
- `annotate_designators` renumbers the whole project hierarchy; run `import_pcb_changes` afterwards.
- `list_operations` recovers lost operation IDs. `apply_operation` retries writing a generated `make_pcb_layout` result that failed to apply; it never reruns the operation and returns `already_applied` for a layout that was already written.
- Tool responses over 8 KiB are saved to a file; the reply holds `path`, `mime_type` and `bytes`. Read that file instead of calling the tool again.
- Do not restore a successfully applied result automatically. Stop, report evidence, and ask the user to choose `KEEP`, `FIX`, or `RESTORE`.

## Finish

Report:

```text
CHANGED: exact files or none
CHECKS: PASS / WARN / FAIL / SKIPPED
OPEN ISSUES: concise findings
CHECKPOINT: id when relevant
NEXT: only the next stage the user requested
```
