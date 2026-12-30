# Reduce the workspace frame to a thin rim

Status: implemented
Translation: current

[中文](2026-10-23-thin-workspace-frame.zh.md)

## Abstract

The former 8px gutter made the workspace look like a floating card. The boot shell and workspace share a 5px gutter and a 14px radius. On macOS, the presence of the navigation rail determines window button placement. Collapsing the list and switching pages leave the buttons in place.

## Geometry and ownership

`WORKSPACE_FRAME_CSS` defines `--lody-frame-gutter` for both the boot shell and `WorkspaceCard`. The default radius matches `radius.large`. The standard card has a shadow and an `::after` highlight. With the rail visible, `WorkspaceColumns` clips the panes together and their fills define the boundaries. See [startup frame and handoff](../../../docs/components-package.md#startup-frame-and-handoff).

Standard window buttons start at (16, 16). In the 60px rail the first button starts at (6, 10) and the buttons centre at y=17. The 34px headers in the list, conversation and side panel centre at y=22.

Moving the native buttons only while the sidebar was collapsed was rejected because window controls would jump during a layout action and renderer state would have to cross into Electron main. Keeping the 8px gutter while lifting page controls to y=23 left only 1px between a 28px button and the canvas edge. Extracting every page header into a new window-level slot could also align the coordinates, but it would broaden a visual correction into a cross-page ownership migration without improving the approved thin-rim composition.

## Verification

Browser coverage compares the static boot frame with the real `WorkspaceCard` and checks the rail width and button placeholders with the list open and closed. Native button positions and hit targets require macOS verification.

This correction partially replaces only the geometry recorded by the earlier [boot-shell handoff decision](../feature/2026-10-19-boot-shell-layout-handoff.md). Its startup ownership and readiness guarantees remain current.
