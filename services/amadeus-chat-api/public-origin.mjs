export function publicOrigin() {
  const url = new URL(process.env.AMADEUS_PUBLIC_URL || "https://amadeus.master-ferrari.com");
  if (url.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/")
    throw new Error("AMADEUS_PUBLIC_URL must be an HTTPS origin");
  return url.origin;
}
