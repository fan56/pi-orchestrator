# 0001 — Public extension API only

Status: accepted

All orchestration core and TUI interactions depend only on the public extension interfaces of `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`. We do not fork pi, patch installed files, or monkey-patch pi internal class prototypes or component trees at runtime: staying on the upstream upgrade line matters more than freedom to reach into internals. Anything the public contract cannot express must be absorbed inside that contract instead, as ADR-0002 and ADR-0003 do.

## Considered Options

- Fork pi and maintain a private distribution — full control, but takes on every upstream merge and release.
- Runtime prototype patch of `AssistantMessageComponent` through a shared module — can replace built-in rendering, but binds the extension to private shapes that any upgrade may break.
- Public extension API only — chosen; keeps the upgrade path and confines risk to what the public contract supports.

## Consequences

- No upstream merge burden and no fragility from tracking private internals.
- The public contract does not allow replacing the built-in `AssistantMessageComponent`; ADR-0002 and ADR-0003 must digest that constraint within the public interface.
