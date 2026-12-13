import { Icon } from "@expo/ui"
import type { ImageSourcePropType } from "react-native"
import type { SFSymbol } from "sf-symbols-typescript"

/**
 * native icons, as sf symbols on ios and material symbols on android
 *
 * android assets are dynamic imports so metro only bundles the side it needs
 */
export const NativeIcons = {
  // settings
  demo: Icon.select({ ios: "flask", android: import("@expo/material-symbols/science.xml") }),
  theme: Icon.select({
    ios: "circle.lefthalf.filled",
    android: import("@expo/material-symbols/contrast.xml"),
  }),
  alerts: Icon.select({ ios: "bell", android: import("@expo/material-symbols/notifications.xml") }),
  quietHours: Icon.select({
    ios: "bell.slash",
    android: import("@expo/material-symbols/notifications_off.xml"),
  }),
  appLock: Icon.select({ ios: "faceid", android: import("@expo/material-symbols/fingerprint.xml") }),
  protectedActions: Icon.select({ ios: "lock", android: import("@expo/material-symbols/lock.xml") }),
  hideSensitive: Icon.select({
    ios: "eye.slash",
    android: import("@expo/material-symbols/visibility_off.xml"),
  }),
  libraries: Icon.select({ ios: "book", android: import("@expo/material-symbols/menu_book.xml") }),
  deployments: Icon.select({
    ios: "shippingbox",
    android: import("@expo/material-symbols/rocket_launch.xml"),
  }),
  backups: Icon.select({
    ios: "externaldrive.badge.timemachine",
    android: import("@expo/material-symbols/backup.xml"),
  }),
  scheduledTasks: Icon.select({
    ios: "calendar.badge.clock",
    android: import("@expo/material-symbols/event_repeat.xml"),
  }),
  start: Icon.select({ ios: "moon", android: import("@expo/material-symbols/bedtime.xml") }),
  end: Icon.select({ ios: "sun.max", android: import("@expo/material-symbols/light_mode.xml") }),

  // infrastructure
  server: Icon.select({ ios: "server.rack", android: import("@expo/material-symbols/dns.xml") }),
  instance: Icon.select({ ios: "square.stack.3d.up", android: import("@expo/material-symbols/hub.xml") }),
  resource: Icon.select({ ios: "books.vertical", android: import("@expo/material-symbols/stacks.xml") }),
  data: Icon.select({ ios: "cylinder.split.1x2", android: import("@expo/material-symbols/database.xml") }),

  // server resources
  resources: {
    cpu: Icon.select({
      ios: "cpu.fill",
      android: import("@expo/material-symbols/developer_board.xml"),
    }),
    ram: Icon.select({
      ios: "memorychip.fill",
      android: import("@expo/material-symbols/memory.xml"),
    }),
  },

  // server access
  ssh: Icon.select({
    ios: "terminal.fill",
    android: import("@expo/material-symbols/terminal.xml"),
  }),

  // status
  healthy: Icon.select({
    ios: "checkmark.circle.fill",
    android: import("@expo/material-symbols/check_circle.xml"),
  }),
  degraded: Icon.select({
    ios: "exclamationmark.triangle.fill",
    android: import("@expo/material-symbols/warning.xml"),
  }),
  unhealthy: Icon.select({ ios: "xmark.octagon.fill", android: import("@expo/material-symbols/error.xml") }),
  unknown: Icon.select({ ios: "questionmark.circle", android: import("@expo/material-symbols/help.xml") }),
  failed: Icon.select({ ios: "xmark.circle.fill", android: import("@expo/material-symbols/cancel.xml") }),
  queued: Icon.select({ ios: "clock", android: import("@expo/material-symbols/schedule.xml") }),
  running: Icon.select({
    ios: "arrow.triangle.2.circlepath",
    android: import("@expo/material-symbols/sync.xml"),
  }),

  info: Icon.select({ ios: "info.circle.fill", android: import("@expo/material-symbols/info.xml") }),

  // notifications
  sourceLocal: Icon.select({ ios: "iphone", android: import("@expo/material-symbols/mobile.xml") }),
  sourceRemote: Icon.select({
    ios: "antenna.radiowaves.left.and.right",
    android: import("@expo/material-symbols/cell_tower.xml"),
  }),
  delivery: Icon.select({ ios: "bell.badge", android: import("@expo/material-symbols/notifications.xml") }),
  event: Icon.select({ ios: "tag", android: import("@expo/material-symbols/label.xml") }),
  payload: Icon.select({ ios: "curlybraces", android: import("@expo/material-symbols/data_object.xml") }),

  // actions
  add: Icon.select({ ios: "plus", android: import("@expo/material-symbols/add.xml") }),
  dismiss: Icon.select({ ios: "xmark", android: import("@expo/material-symbols/close.xml") }),
  restore: Icon.select({
    ios: "arrow.uturn.backward",
    android: import("@expo/material-symbols/refresh.xml"),
  }),
  filter: Icon.select({
    ios: "line.3.horizontal.decrease.circle",
    android: import("@expo/material-symbols/filter_list.xml"),
  }),
  refresh: Icon.select({ ios: "arrow.clockwise", android: import("@expo/material-symbols/refresh.xml") }),
  edit: Icon.select({ ios: "pencil", android: import("@expo/material-symbols/edit.xml") }),
  commit: Icon.select({ ios: "arrow.triangle.branch", android: import("@expo/material-symbols/commit.xml") }),
  trigger: Icon.select({ ios: "bolt", android: import("@expo/material-symbols/bolt.xml") }),
  duration: Icon.select({ ios: "timer", android: import("@expo/material-symbols/timer.xml") }),
  started: Icon.select({ ios: "calendar", android: import("@expo/material-symbols/calendar_today.xml") }),
  identifier: Icon.select({ ios: "number", android: import("@expo/material-symbols/tag.xml") }),
  terminal: Icon.select({ ios: "terminal", android: import("@expo/material-symbols/terminal.xml") }),
  redeploy: Icon.select({
    ios: "arrow.clockwise.circle",
    android: import("@expo/material-symbols/replay.xml"),
  }),
  rollback: Icon.select({
    ios: "arrow.uturn.backward.circle",
    android: import("@expo/material-symbols/history.xml"),
  }),
  play: Icon.select({ ios: "play.fill", android: import("@expo/material-symbols/play_arrow.xml") }),
  stop: Icon.select({ ios: "stop.fill", android: import("@expo/material-symbols/stop.xml") }),
  locked: Icon.select({ ios: "lock.fill", android: import("@expo/material-symbols/lock.xml") }),
  cloud: Icon.select({ ios: "cloud", android: import("@expo/material-symbols/cloud.xml") }),
  cloudLinked: Icon.select({
    ios: "checkmark.icloud",
    android: import("@expo/material-symbols/cloud_done.xml"),
  }),
  account: Icon.select({
    ios: "person.crop.circle",
    android: import("@expo/material-symbols/account_circle.xml"),
  }),
  scan: Icon.select({
    ios: "qrcode.viewfinder",
    android: import("@expo/material-symbols/qr_code_scanner.xml"),
  }),
  unpair: Icon.select({ ios: "xmark.circle", android: import("@expo/material-symbols/link_off.xml") }),
  signOut: Icon.select({
    ios: "rectangle.portrait.and.arrow.right",
    android: import("@expo/material-symbols/logout.xml"),
  }),
  more: Icon.select({ ios: "ellipsis", android: import("@expo/material-symbols/more_vert.xml") }),
  copy: Icon.select({ ios: "doc.on.doc", android: import("@expo/material-symbols/content_copy.xml") }),
  sort: Icon.select({ ios: "arrow.up.arrow.down", android: import("@expo/material-symbols/sort.xml") }),
  trash: Icon.select({ ios: "trash", android: import("@expo/material-symbols/delete_forever.xml") }),
  reset: Icon.select({
    ios: "arrow.counterclockwise",
    android: import("@expo/material-symbols/refresh.xml"),
  }),
  project: Icon.select({ ios: "folder", android: import("@expo/material-symbols/layers.xml") }),
  notify: Icon.select({ ios: "bell", android: import("@expo/material-symbols/notifications.xml") }),
  notifyOn: Icon.select({
    ios: "bell.fill",
    android: import("@expo/material-symbols/notifications_active.xml"),
  }),
  logs: Icon.select({ ios: "text.alignleft", android: import("@expo/material-symbols/list_alt.xml") }),
  cancel: Icon.select({ ios: "stop.circle", android: import("@expo/material-symbols/block.xml") }),
  send: Icon.select({ ios: "paperplane", android: import("@expo/material-symbols/send.xml") }),
  key: Icon.select({ ios: "key", android: import("@expo/material-symbols/key.xml") }),
  device: Icon.select({ ios: "iphone", android: import("@expo/material-symbols/mobile.xml") }),
  bug: Icon.select({ ios: "ladybug", android: import("@expo/material-symbols/bug_report.xml") }),
  github: Icon.select({
    ios: "chevron.left.forwardslash.chevron.right",
    android: import("@expo/material-symbols/code.xml"),
  }),
} as const

/**
 * single resolved icon value
 */
type NativeIconValue = ReturnType<typeof Icon.select>

/**
 * dotted paths to every icon leaf, nested groups included
 *
 * @example "server" | "resources.cpu" | "resources.ram"
 */
type NativeIconPaths<T> = {
  [K in keyof T & string]: [NativeIconValue] extends [T[K]] ? K : `${K}.${NativeIconPaths<T[K]>}`
}[keyof T & string]

export type NativeIconName = NativeIconPaths<typeof NativeIcons>

/**
 * resolve an icon by name, supporting dotted lookup for nested groups
 *
 * @param name icon name, e.g. `server` or `resources.cpu`
 *
 * @returns {NativeIconValue} sf symbol on ios, image source on android
 */
export const nativeIcon = (name: NativeIconName): NativeIconValue =>
  name
    .split(".")
    .reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], NativeIcons) as NativeIconValue

/**
 * icon for native header toolbar items
 *
 * @param name icon name
 *
 * @returns {SFSymbol | ImageSourcePropType} sf symbol on ios, image source on android
 */
export const toolbarIcon = (name: NativeIconName) => nativeIcon(name) as SFSymbol | ImageSourcePropType
