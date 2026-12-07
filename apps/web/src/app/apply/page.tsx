import { redirect } from "next/navigation";

/**
 * The borrower's Home used to live here. Old links, reminders and returns
 * from the bank or ID check still land here, so pass them on with their query.
 */
export default async function ApplyPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) query.append(key, item);
    }
  }
  const rest = query.toString();
  redirect(rest ? `/beranda?${rest}` : "/beranda");
}
