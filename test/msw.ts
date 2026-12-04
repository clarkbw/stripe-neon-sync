import { http, HttpResponse, type HttpHandler } from "msw";
import { setupServer } from "msw/node";

export type Call = { method: string; path: string; query: URLSearchParams; body: string; headers: Headers };

// Every Stripe request a handler below answered, in arrival order. Reset after each test (test/setup.ts).
export const calls: Call[] = [];

export function resetCalls(): void {
  calls.length = 0;
}

export const server = setupServer();

type Reply = Response | object | ((request: Request) => Response | object | Promise<Response | object>);

// GET/POST/DELETE https://api.stripe.com<path>, in msw path syntax (e.g. "/v1/customers/:id"). An object is sent as
// JSON; a function gets the Request and may return a Response (for an error status or a delay).
export function stripeRoute(verb: "get" | "post" | "delete", path: string, reply: Reply): HttpHandler {
  return http[verb](`https://api.stripe.com${path}`, async ({ request }) => {
    const url = new URL(request.url);
    calls.push({
      method: verb.toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: await request.clone().text(),
      headers: request.headers,
    });
    const value = typeof reply === "function" ? await reply(request) : reply;
    return value instanceof Response ? value.clone() : HttpResponse.json(value as Record<string, unknown>);
  });
}

// A Stripe API error body, as the SDK expects it.
export function stripeError(status: number, type: string, code?: string, message = "test error"): Response {
  return HttpResponse.json({ error: { type, code, message } }, { status });
}
