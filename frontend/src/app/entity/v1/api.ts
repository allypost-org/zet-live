import { isErr, try$ } from "@allynet/ishod";
import { fromBinary, type DescMessage, type MessageShape } from "@bufbuild/protobuf";
import { sessionToken } from "@/auth-store";
import { z } from "zod";

export const apiErrorSchema = z.object({
  error: z.string(),
  status: z.number(),
});

export type ApiError = z.infer<typeof apiErrorSchema>;

export type ApiResponse<T> = { data: T; error: null } | { data: null; error: ApiError };

async function sendRequest(url: string, headers: Headers, options?: RequestInit) {
  const token = sessionToken();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return try$(fetch(url, { ...options, headers }));
}

/** Fetches a protobuf message. The server sends errors as JSON. */
export async function apiFetchMessage<T extends DescMessage>(
  url: string,
  schema: T,
  options?: RequestInit,
): Promise<ApiResponse<MessageShape<T>>> {
  const headers = new Headers(options?.headers);
  headers.set("Accept", "application/x-protobuf");
  const resp = await sendRequest(url, headers, options);
  if (isErr(resp)) {
    return {
      data: null,
      error: { error: "Network error", status: 0 },
    };
  }

  if (!resp.data.ok) {
    const apiError = apiErrorSchema.safeParse(await resp.data.json().catch(() => null));
    return {
      data: null,
      error: apiError.data ?? { error: `Request failed: ${resp.data.status}`, status: 0 },
    };
  }

  try {
    const body = new Uint8Array(await resp.data.arrayBuffer());
    return { data: fromBinary(schema, body), error: null };
  } catch (error) {
    return {
      data: null,
      error: { error: `Failed to decode response: ${error}`, status: 0 },
    };
  }
}

export async function apiFetch<T>(
  url: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  options?: RequestInit,
): Promise<ApiResponse<T>> {
  const headers = new Headers(options?.headers);
  if (options?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const resp = await sendRequest(url, headers, options);
  if (isErr(resp)) {
    return {
      data: null,
      error: { error: "Network error", status: 0 },
    };
  }

  const respJson = await try$(resp.data.json());
  if (isErr(respJson)) {
    return {
      data: null,
      error: { error: `Failed to parse response body as JSON: ${respJson.error}`, status: 0 },
    };
  }

  const apiSchema = await z.union([apiErrorSchema, schema]).safeParseAsync(respJson.data);

  if (!apiSchema.success) {
    return {
      data: null,
      error: { error: `Response validation failed: ${apiSchema.error.message}`, status: 0 },
    };
  }

  if (apiSchema.data && typeof apiSchema.data === "object" && "error" in apiSchema.data) {
    return {
      data: null,
      error: apiSchema.data,
    };
  }

  return {
    data: apiSchema.data,
    error: null,
  };
}
