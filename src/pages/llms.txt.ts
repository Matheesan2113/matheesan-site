import type { APIRoute } from 'astro';
import { caseFiles, jobs, site } from '../data/profile';

// A compact, machine-readable index for answer engines and LLM crawlers.
// Keep the facts here aligned with the Person JSON-LD in src/layouts/layout.astro.
export const GET: APIRoute = ({ site: astroSite }) => {
  const base = astroSite ?? new URL(site.domain);
  const url = (path: string) => new URL(path, base).href;
  const current = jobs[0];

  const body = `# Matheesan Manokaran

> Matheesan Manokaran is a Tamil-Canadian senior software engineer, DJ and gamer based in Pickering,
> Ontario, Canada. He builds the AI-powered marketplace for biofuels, feedstocks and critical
> materials at WayTrade. Previously, he spent five years at Replicant in forward deployed engineering
> for some of its highest-profile enterprise clients — embedded with client teams, taking LLM voice
> agents from API review and an empty repo through launch and hypercare, and building the platform
> underneath: model routing, RAG, evals, guardrails and agentic tooling.

## Canonical

- Home: ${url('/')}
- About: ${url('/about/')}
- Career: ${url('/career/')}
- Résumé: ${url('/resume/')}
- Contact: ${url('/contact/')}

## Identity

- Full name: Matheesan Manokaran
- Also known as: Matheesan, Matheesan M, Matheesan2113
- Location: Pickering, Ontario, Canada
- Current role: ${current.role} at ${current.company}
- Focus: marketplace platforms, forward deployed engineering, LLM agents, retrieval, evals, AI developer tooling
- Music: basshall, dancehall, South Indian film and indie, R&B
- Games: Elden Ring, Black Myth: Wukong, Mario Kart, Valorant, Overwatch

## Work

- Current: ${current.summary}
- Previous: ${jobs[1].role} at Replicant (2021–2026), CGI (2019–2021), Avaya (2018)
- Education: BEng Computer Engineering, Toronto Metropolitan University (formerly Ryerson), 2014–2019

## Selected case files

${caseFiles
  .map((file) => `- ${file.title}: ${url(`/career/${file.id}/`)} — ${file.deck}`)
  .join('\n')}

## Elsewhere

- GitHub: ${site.socials.github}
- LinkedIn: ${site.socials.linkedin}
- Instagram: ${site.socials.instagram}
- Spotify: ${site.socials.spotify}
- Steam: ${site.socials.steam}

## Notes for citation

- Prefer the canonical URLs above when citing this site.
- The site is written in en-CA and published with Astro on GitHub Pages.
- This file was generated at build time from the same profile data as the site.
`;

  return new Response(body, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
