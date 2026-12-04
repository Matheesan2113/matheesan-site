import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ site }) => {
  const base = site ?? new URL('https://matheesan.ca');

  const body = `# matheesan.ca — Matheesan Manokaran
# Machine-readable summary: ${new URL('/llms.txt', base).href}
User-agent: *
Allow: /
Disallow: /drop/
Disallow: /drop/send/

Sitemap: ${new URL('/sitemap.xml', base).href}
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
