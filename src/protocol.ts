import { z } from "zod";

export class CuaError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function reason(error: unknown) {
  return {
    code: error instanceof CuaError ? error.code : "execution_error",
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      2048,
    ),
  };
}

export const Run = z.strictObject({
  code: z.string().trim().min(1).max(100_000),
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
});
export type RunOptions = z.infer<typeof Run>;

const id = z.string().min(1).max(4096);
const app = { appId: id };
const window = { ...app, windowId: id };
const element = { ...window, snapshotId: id, elementId: id };
const pixel = z.number().int().min(0).max(65535);
// On Windows a frame identifies an optional coordinate transform.
const point = { ...window, frameId: id.optional(), x: pixel, y: pixel };
const region = z
  .strictObject({
    x: pixel,
    y: pixel,
    width: pixel.positive(),
    height: pixel.positive(),
  })
  .optional();
const display = { displayId: id };
const screenPoint = { ...display, frameId: id.optional(), x: pixel, y: pixel };
const text = z.string().max(65536);
export const Displays = z
  .array(
    z.object({
      id,
      name: z.string().max(1024),
      primary: z.boolean(),
      width: pixel.positive(),
      height: pixel.positive(),
      pixelWidth: pixel.positive().optional(),
      pixelHeight: pixel.positive().optional(),
    }),
  )
  .max(64);
export const App = z.object({ id, name: z.string().max(1024) });
export type Application = z.infer<typeof App>;
export const Windows = z
  .array(z.object({ id, title: z.string().max(8192) }))
  .max(4096);
export const Consent = z.strictObject({
  requestId: id,
  allowed: z.boolean(),
  sessionControl: z.literal(true).optional(),
});
export const operations = {
  wait: z.strictObject({ ms: z.number().int().min(0).max(10000) }),
  listApps: z.strictObject({}),
  runningApp: z.strictObject({ name: id }),
  openApp: z.strictObject({ name: z.string().trim().min(1).max(128) }),
  listDisplays: z.strictObject({}),
  displayReadScreen: z.strictObject(display),
  displayScreenshot: z.union([
    z.strictObject({
      ...display,
      region,
    }),
    z.strictObject({ ...display, taskbar: z.literal(true) }),
  ]),
  displayClick: z.strictObject(screenPoint),
  displayTypeText: z.strictObject({
    ...display,
    frameId: id.optional(),
    text: text.min(1).max(4096),
  }),
  displayPressKey: z.strictObject({
    ...display,
    frameId: id.optional(),
    key: z.string().min(1).max(64),
    modifiers: z.array(z.string().max(16)).max(4).optional(),
  }),
  displayScroll: z.strictObject({
    ...screenPoint,
    delta: z
      .number()
      .int()
      .min(-12000)
      .max(12000)
      .refine((n) => n !== 0),
  }),
  getWindows: z.strictObject(app),
  focus: z.strictObject(window),
  tree: z.strictObject(window),
  screenshot: z.strictObject({
    ...window,
    region,
  }),
  readScreen: z.strictObject({
    ...window,
    region,
    scale: z.number().int().min(1).max(4).optional(),
  }),
  clickElement: z.strictObject(element),
  invoke: z.strictObject(element),
  toggle: z.strictObject(element),
  select: z.strictObject(element),
  choose: z.strictObject({ ...element, value: text.min(1).max(256) }),
  setValue: z.strictObject({ ...element, value: text }),
  click: z.strictObject(point),
  scroll: z.strictObject({
    ...point,
    delta: z.number().int().min(-12000).max(12000),
  }),
  typeText: z.strictObject({ ...window, text }),
  pressKey: z.strictObject({
    ...window,
    key: z.string().min(1).max(64),
    modifiers: z.array(z.string().max(16)).max(4).optional(),
  }),
};
export function validate(
  method: string,
  params: unknown,
): Record<string, unknown> {
  if (!Object.hasOwn(operations, method))
    throw new CuaError("unsupported", "Unknown desktop operation");
  const parsed =
    operations[method as keyof typeof operations].safeParse(params);
  if (!parsed.success)
    throw new CuaError("invalid_params", "Invalid arguments for " + method);
  return parsed.data;
}

export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };
// Return the numbered legend alongside the PNG. Keep opaque ids available
// in the guest for scripting; a model only needs numbers, roles and labels.
const legend = z
  .array(
    z.object({
      number: pixel.positive(),
      text: z.string().transform((v) => v.slice(0, 120)),
      role: z.string().max(80),
    }),
  )
  .max(256);
function windowInfo(value: object) {
  const v = value as Record<string, unknown>;
  const labels =
    Array.isArray(v.labels) && typeof v.snapshotId === "string"
      ? legend.safeParse(v.labels)
      : undefined;
  const crop = region.safeParse(v.region);
  return {
    ...(v.popup === true
      ? {
          popup: true,
          hint: "Use this same window handle to act on the dialog.",
          popupTitle:
            typeof v.popupTitle === "string"
              ? v.popupTitle.slice(0, 160)
              : undefined,
        }
      : {}),
    ...(labels?.success ? { labels: labels.data } : {}),
    ...(labels?.success && v.truncated === true ? { truncated: true } : {}),
    ...(crop.success && crop.data ? { region: crop.data } : {}),
    ...(typeof v.scale === "number" && v.scale > 1 ? { scale: v.scale } : {}),
  };
}
export function content(values: unknown[], includeBounds = false): Content[] {
  if (!values.length)
    return [
      {
        type: "text",
        text: "No output. Use inspect(value) to return an observation.",
      },
    ];
  return values.flatMap<Content>((value) => {
    if (
      typeof value === "object" &&
      value !== null &&
      "mimeType" in value &&
      value.mimeType === "image/png" &&
      "data" in value &&
      typeof value.data === "string" &&
      value.data.startsWith("iVBORw0KGgo")
    ) {
      const image: Content = {
        type: "image",
        mimeType: "image/png",
        data: value.data,
      };
      if (
        (includeBounds ||
          ("snapshotId" in value && "labels" in value) ||
          "popup" in value) &&
        "width" in value &&
        typeof value.width === "number" &&
        "height" in value &&
        typeof value.height === "number"
      ) {
        const size = {
          width: value.width,
          height: value.height,
          ...("displayId" in value && typeof value.displayId === "string"
            ? {
                displayId: value.displayId,
                ...("foreground" in value &&
                typeof value.foreground === "string"
                  ? { foreground: value.foreground }
                  : {}),
              }
            : {
                active: "active" in value && value.active === true,
                ...windowInfo(value),
              }),
        };
        return [{ type: "text", text: JSON.stringify(size) }, image];
      }
      return image;
    }
    return {
      type: "text",
      text:
        typeof value === "string"
          ? value
          : (JSON.stringify(value) ?? "undefined"),
    };
  });
}
