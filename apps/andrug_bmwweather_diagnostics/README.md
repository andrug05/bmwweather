# BMW Weather Diagnostics 0.2.5 — native OAP app

This is a source-package app for BMW MGU ID7. MGU Store discovers it through the root `mgu-repo.json` and builds it on the head unit using the installed BMW OAP SDK.

The app gets its data directory from its runtime OAP UID. The background diagnostics service discovers the installed app UID from the OAP registry and places the report and request marker in that app's data directory. The Bridge's own diagnostic report remains in the Weather data directory (`oap_12214/data`).

- `mgu-app.json`: source modules, SDK modules and supported HMI.
- `src/diagnostics.js`: RHMI application logic.
- `package/`: OAP package metadata and ID7 RHMI resources.
- `package/rhmiData/variantGroups/Common/images/`: app tile icon.
- `../..` `native/andrug_bmwweather_diagnostics/`: standalone service source.

The app UUID and entry-point UUID remain unchanged so the installed iDrive tile is preserved.
