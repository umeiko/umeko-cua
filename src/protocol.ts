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
const point = { ...window, frameId: id, x: pixel, y: pixel };
const display = { displayId: id };
const screenPoint = { ...display, frameId: id, x: pixel, y: pixel };
const text = z.string().max(65536);
export const Displays = z
  .array(
    z.object({
      id,
      name: z.string().max(1024),
      primary: z.boolean(),
      width: pixel.positive(),
      height: pixel.positive(),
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
  listDisplays: z.strictObject({}),
  displayReadScreen: z.strictObject(display),
  displayScreenshot: z.strictObject(display),
  displayClick: z.strictObject(screenPoint),
  displayTypeText: z.strictObject({
    ...display,
    frameId: id,
    text: text.min(1).max(4096),
  }),
  displayPressKey: z.strictObject({
    ...display,
    frameId: id,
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
    region: z.strictObject({ x: pixel, y: pixel, width: pixel.positive(), height: pixel.positive() }).optional(),
  }),
  readScreen: z.strictObject(window),
  invoke: z.strictObject(element),
  toggle: z.strictObject(element),
  select: z.strictObject(element),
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
        includeBounds &&
        "width" in value &&
        typeof value.width === "number" &&
        "height" in value &&
        typeof value.height === "number"
      ) {
        const size = {
          width: value.width,
          height: value.height,
          ...("displayId" in value && typeof value.displayId === "string"
            ? { displayId: value.displayId }
            : { active: "active" in value && value.active === true }),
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
