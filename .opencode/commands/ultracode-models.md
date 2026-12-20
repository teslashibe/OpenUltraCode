---
description: Show or change the persistent OpenUltraCode role and fusion agent models.
---

Role model configuration arguments:

```text
$ARGUMENTS
```

This is a configuration command, not a task workflow. Keep the current selected model unchanged unless `--coordinator` or `--all` explicitly changes the subagent configuration.

Accepted syntax:

```text
/ultracode-models
/ultracode-models --all <provider/model[#variant]|inherit>
/ultracode-models --planner <provider/model[#variant]|inherit> --implementer <provider/model[#variant]|inherit> --adversary <provider/model[#variant]|inherit> --reconciler <provider/model[#variant]|inherit> --verifier <provider/model[#variant]|inherit> --researcher <provider/model[#variant]|inherit> --panel-a <provider/model[#max]> --panel-b <provider/model[#max]> --decider <provider/model[#max]>
```

When arguments are empty, call `open_ultracode_configure_models` with `{}` and report the configured model (or `"inherit"`) for every workflow role (`coordinator`, `planner`, `implementer`, `adversary`, `reconciler`, `verifier`, `researcher`) and fusion role (`panelA`, `panelB`, `decider`), plus any `configOverrides` set in `opencode.json`.

When arguments request changes:

1. Call `open_ultracode_configure_models` once with the requested role keys (`all`, `coordinator`, `planner`, `implementer`, `adversary`, `reconciler`, `verifier`, `researcher`, `panelA`, `panelB`, `decider`).
2. Report the updated role models, changed status, directory, and reload advice returned by the tool.
