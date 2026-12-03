import { Command, MenuItem, Panel, Plugin, Style, type PanelTab } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal } from "solid-js"
import { definition } from "./gui/definition.js"
import { DashboardView } from "./gui/dashboard.js"
import { forgetPanelState } from "./gui/panel-state.js"
import { panelCss } from "./gui/css.js"
import { resolveRootID, visibleRows, type AgentStatus } from "./gui/model.js"

type Snapshot = { status: AgentStatus; title: string; agent?: string; endedAt?: number; busyAt?: number }

/** Statuses worth a notification; `idle` is a waypoint, not an end. */
const TERMINAL: ReadonlySet<AgentStatus> = new Set(["succeeded", "failed", "interrupted"])

export default Plugin.define({
  ...definition,
  setup(ctx) {
    const key = `${ctx.id}:agents`
    // The user keeps the panel open: the host stores tabs per session, so a new session would otherwise start closed.
    // Restored once from the persisted layout after it mounts: before that `ready()` is false and there is no
    // current session, so a read in `setup` would always start unpinned.
    let pinned = false
    // The panel was on screen, not merely in the strip: a session switch may bring it back only while this holds.
    let keepVisible = false
    const pin = () => {
      pinned = true
      keepVisible = true
    }

    let initialized = false
    createEffect(() => {
      if (initialized) return
      if (!ctx.layout.ready()) return
      const current = ctx.sessions.current()
      if (!current) return
      initialized = true
      const state = ctx.layout.state(key, current)
      pinned =
        state !== "closed" ||
        ctx.sessions.list().some((session) => ctx.layout.state(key, session) !== "closed")
      keepVisible = state === "visible"
      // Pinned but closed in the restored current session: open it once here, so no tab switch is needed after a restart.
      // `append` keeps the selection and the preview slot: the restore must not steal another panel's tab.
      if (pinned && state === "closed") {
        ctx.layout.open(key, current, { tab: "append" })
      }
    })

    let trackedKey: string | undefined
    createEffect(() => {
      if (!ctx.layout.ready()) return
      const current = ctx.sessions.current()
      if (!current) return
      const state = ctx.layout.state(key, current)
      if (current.key !== trackedKey) {
        trackedKey = current.key
        // Reopening a tab whose pane the user hid used to force the side region back open on every switch.
        if (keepVisible && state !== "visible") {
          ctx.layout.open(key, current, { tab: "select" })
          return
        }
        if (pinned && state === "closed") {
          ctx.layout.open(key, current, { tab: "append" })
        }
        return
      }
      // Same session: mirror the user's manual show/hide so a later switch honours it.
      if (state === "visible") {
        pinned = true
        keepVisible = true
      } else if (state === "active" || state === "closed") {
        keepVisible = false
      }
    })

    // The routed session's rows, computed once per update: the running count and the notification snapshot share it.
    const currentRows = createMemo(() => {
      const current = ctx.sessions.current()
      return current ? visibleRows(current.server.data.session, current) : undefined
    })

    // Running count for the tab title, so a background subagent is visible without the window-bottom strip.
    const [running, setRunning] = createSignal(0)
    createEffect(() => {
      setRunning(currentRows()?.filter((row) => !row.ellipsis && row.status === "running").length ?? 0)
    })

    // Last snapshot of the routed session's rows: a row that reaches a terminal status after another one notifies,
    // a first sight of a row or a session does not. The old strip owned this; the panel itself is per session now.
    let snapshot = new Map<string, Snapshot>()
    let routeRoot: string | undefined
    createEffect(() => {
      const current = ctx.sessions.current()
      const rows = currentRows()
      const next = new Map<string, Snapshot>()
      if (current && rows) {
        for (const row of rows) {
          if (row.ellipsis) continue
          next.set(row.id, {
            status: row.status,
            title: row.title,
            agent: row.agent,
            endedAt: row.endedAt,
            busyAt: row.busyAt,
          })
        }
      }
      // Keyed by the family root: navigating into a subagent must not reset the snapshot and re-notify.
      const nextRoot = current
        ? `${current.server.id}\n${resolveRootID(current.server.data.session.list(), current.id)}`
        : undefined
      const previous = nextRoot && nextRoot === routeRoot ? snapshot : undefined
      routeRoot = nextRoot
      snapshot = next
      if (!current || !previous) return
      for (const [id, row] of next) {
        const prior = previous.get(id)
        if (!prior || prior.status === row.status || !TERMINAL.has(row.status)) continue
        void ctx.attention.notify({
          title: ctx.t("notify.done", { title: row.title }),
          message: row.agent,
          variant: row.status === "failed" ? "error" : "default",
          session: { server: current.server.id, id },
          id: `${nextRoot}:${id}:${row.status}:${row.endedAt ?? row.busyAt ?? 0}`,
        })
      }
    })

    const tab: PanelTab = {
      id: "agents",
      get title() {
        const count = running()
        return count > 0 ? `${ctx.t("panel.title")} · ${count}` : ctx.t("panel.title")
      },
      closable: "compact",
      fallback: true,
    }

    const panel: Panel = {
      // The panel id keys the app's stored side width and its narrow-screen mobile view, so a width the user
      // dragged under the old id is no longer read; the tab id and its `agents` key are unchanged, so stored
      // tabs and pinning survive.
      id: "agents-side",
      region: "side",
      mobile: {
        get title() {
          return ctx.t("panel.title")
        },
        order: 62,
        kind: "menu",
        icon: "fork",
      },
      list: (input) => (pinned || input.open.includes("agents") ? [tab] : []),
      render: (props) => <DashboardView session={props.session} />,
      close: (input) => {
        pinned = false
        // The panel's view state belongs to a session that no longer shows it: drop it so closing tabs does not leak.
        forgetPanelState(input.session.key)
      },
    }

    ctx.add(Panel, panel)
    ctx.add(Style, panelCss)
    ctx.add(
      MenuItem,
      (): MenuItem => {
        const session = ctx.sessions.current()
        return {
          menu: "session.panel",
          id: "open",
          title: ctx.t("menu.open"),
          icon: "fork",
          keybind: `${ctx.id}.open`,
          opened: !!session && ctx.layout.state(key, session) !== "closed",
          run: () => {
            const current = ctx.sessions.current()
            pin()
            if (current) ctx.layout.open(key, current)
          },
        }
      },
    )
    ctx.add(
      Command,
      (): Command => ({
        id: "open",
        title: ctx.t("command.open"),
        // Default keybind; the command only opens, so pressing it again is harmless.
        bind: "mod+alt+a",
        section: "navigation",
        slash: { name: "agents" },
        enabled: !!ctx.sessions.current(),
        run: () => {
          const current = ctx.sessions.current()
          pin()
          if (current) ctx.layout.open(key, current)
        },
      }),
    )
  },
})
