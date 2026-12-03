import { apiRoute } from "@lokartha/server/next";

export const dynamic = "force-dynamic";

const handler = apiRoute();
export const GET = handler;
export const DELETE = handler;
