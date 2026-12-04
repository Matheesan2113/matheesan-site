# SEO and name-search playbook

The goal: a search for **Matheesan** or **Matheesan Manokaran** should return
[matheesan.ca](https://matheesan.ca) first, with the right pages close behind.

Search ranking is not a switch. The site now has the technical and on-page pieces; the remaining work
is indexing, profile consistency and links. This file is the operator checklist.

## What the site already does

| Piece | Where |
|---|---|
| Exact name in the home `<title>`, H1, meta description and body | `src/components/Hero.astro`, `src/layouts/layout.astro` |
| Full name on about, résumé, footer, terminal and page titles | `src/pages/about.astro`, `src/pages/resume.astro`, `src/components/Footer.astro` |
| `Person` + `ProfilePage` / `AboutPage` / `CollectionPage` JSON-LD | `src/layouts/layout.astro` |
| `BreadcrumbList` on every inner page | `src/layouts/layout.astro` |
| `sameAs` links to GitHub, LinkedIn, Instagram, Spotify and Steam | `src/layouts/layout.astro` |
| `rel="me"` links in the head and footer | `src/layouts/layout.astro`, `src/components/Footer.astro` |
| Canonicals, Open Graph, Twitter cards, RSS | `src/layouts/layout.astro`, `src/pages/rss.xml.ts` |
| Sitemap with `lastmod`, robots rules | `src/pages/sitemap.xml.ts`, `src/pages/robots.txt.ts` |
| `llms.txt` summary for answer engines | `src/pages/llms.txt.ts` |
| IndexNow submission after deploy (Bing, Yandex, Seznam, Naver) | `scripts/indexnow.mjs`, `.github/workflows/deploy.yml` |
| Google Search Console verification meta tag | `src/layouts/layout.astro` |

## 1. Google Search Console (do this once)

The verification meta tag is already in the `<head>`, so the property should verify without a new
deploy.

1. Open [Google Search Console](https://search.google.com/search-console).
2. Add a **URL-prefix** property for `https://matheesan.ca/` (or confirm the existing one).
3. If it is not verified, use the HTML tag method and confirm the tag matches
   `t4-H3qLM-jIxgSMy0rGKTfcaADngXaLvQWYjDe5JsEU`.
4. Open **Sitemaps** and submit `https://matheesan.ca/sitemap.xml`.
5. Use **URL Inspection** on these pages, then **Request indexing** for each:
   - `https://matheesan.ca/`
   - `https://matheesan.ca/about/`
   - `https://matheesan.ca/resume/`
   - `https://matheesan.ca/career/`
6. Check **Pages → Not indexed** after a few days. `noindex` is intentional on `/drop/` and
   `/drop/send/`; everything else should be indexable.
7. Check **Enhancements** for breadcrumb or profile rich-result errors after Google recrawls.

Google can take days to weeks to recrawl. Do not resubmit the same URL repeatedly.

## 2. Bing Webmaster Tools (do this once)

Bing also feeds Copilot and some AI answer surfaces. The IndexNow job handles submissions after each
deploy, but the property should still be registered.

1. Open [Bing Webmaster Tools](https://www.bing.com/webmasters).
2. Add `https://matheesan.ca/` and verify it (the Search Console import is the fastest path).
3. Submit `https://matheesan.ca/sitemap.xml`.
4. Run `npm run indexnow` locally if you want to submit immediately without waiting for a deploy.
   The key file is `public/64dbf4ebbcc4d9110b8c470861eeb6bc.txt`.
5. Confirm the key file is live at
   `https://matheesan.ca/64dbf4ebbcc4d9110b8c470861eeb6bc.txt` before expecting a `200` from
   IndexNow.

IndexNow does not affect Google. Google discovers the site through the sitemap and links.

## 3. GitHub (mostly done)

Done from this repository:

- A profile README was created at
  [github.com/Matheesan2113](https://github.com/Matheesan2113) with the site link and exact name.
- `matheesan-site` now has the description, homepage `https://matheesan.ca` and SEO-related topics.
- Author links were added to the READMEs of `imagegen-studio`, `the-citadel`, `homelab` and
  `tsn-iptv-playlist`.
- The archived `personal-site-mm` and `personalsite25` READMEs now point at the current site instead
  of looking like competing personal sites.

Still manual because the installed `gh` token does not have the `user` scope:

1. Run `gh auth refresh -h github.com -s user` once, then update the profile fields with:
   ```bash
   gh api user -X PATCH \
     -f name="Matheesan Manokaran" \
     -f bio="Senior software engineer at WayTrade. Marketplace platforms, LLM agents and evals. DJ and gamer. matheesan.ca" \
     -f blog="https://matheesan.ca" \
     -f location="Pickering, Ontario, Canada" \
     -f company="WayTrade" \
     -F hireable=true
   ```
2. Or edit [github.com/settings/profile](https://github.com/settings/profile) by hand.
3. Confirm the profile sidebar shows the site as `matheesan.ca`.

The profile README is the strongest single backlink available here. Keep the first line and the
`matheesan.ca` link above the fold.

## 4. LinkedIn

LinkedIn is usually the strongest external result for a person's name. It should agree with the site.

- **Headline:** `Senior Software Engineer at WayTrade | Marketplace Platforms, LLM Agents & Evals | matheesan.ca`
- **About:** lead with `Matheesan Manokaran is a senior software engineer...`, then the same story as
  the site. Put `matheesan.ca` in the first two lines.
- **Contact info → Website:** `https://matheesan.ca` (label it `Personal site` or `Portfolio`).
- **Featured:** link the site, the agentic workbench case study, and the résumé.
- **Custom URL:** keep `linkedin.com/in/matheesanm` stable.

Do not paste a different biography. The same name, role, location and links across profiles are what
help Google connect the entity.

## 5. Instagram, Spotify and Steam

- **Instagram:** use the name field for `Matheesan Manokaran` (not just a handle), put
  `engineer · DJ · gamer` in the bio, and set the only link to `https://matheesan.ca`.
- **Spotify:** the profile name is already `Matheesan Manokaran`; keep it. Add the site to playlist
  descriptions only where it is natural, not on every list.
- **Steam:** set the profile name to `Matheesan Manokaran` or `Moongod · Matheesan`, and put
  `matheesan.ca` in the summary. The custom URL `DragonKingSlayer25` is already linked from the site.

## 6. Other profiles worth claiming

Only create or update profiles that are genuinely yours and that you will keep current. A thin,
duplicate profile can hurt more than it helps.

- **Devpost** — hackathon projects are already associated with the name; add the site to the
  portfolio links.
- **GitHub Gist** — optional; one pinned gist with the site and links is enough.
- **About.me / Linktree** — not needed. The site is the hub, and a second hub splits the signal.
- **Crunchbase / Wikipedia / Wikidata** — do not create these to game a search result. They require
  independent notability and will be removed.

## 7. Content and links after launch

The durable ranking signal is other people linking to the site with the name or the domain.

- Publish a note when a case study ships, and link it from LinkedIn and GitHub.
- Add `matheesan.ca` to the profile of every project that has a README, demo page or package listing.
- When a project gets a release, add the site to the release notes or project page.
- Prefer natural anchor text: `matheesan.ca`, `Matheesan Manokaran`, or the page title. Avoid
  repeating the exact same anchor everywhere.
- Keep the notes collection active. Fresh, original pages are easier to index and easier to link to.

## 8. Measuring

Check monthly, not daily:

- Google Search Console → **Performance** → queries `matheesan`, `matheesan manokaran`, `matheesan.ca`.
- Bing Webmaster Tools → **Search performance**.
- Search the name in a private window and note which page ranks first and which external profile
  outranks it. The goal is the site first, then about/resume, then LinkedIn/GitHub.
- If an external profile outranks the site, strengthen the site page that matches that intent
  (usually the about page) and add one more link to it.

## Guardrails

- No doorway pages, keyword stuffing, paid link schemes or fake profiles. They are easy to detect and
  can suppress the domain.
- Keep the `Person` facts true: current employer, location, education, languages and profiles.
- Do not add `noindex` to a page that should rank; the only intentional `noindex` pages are the drop
  box routes.
- Keep the IndexNow key file and `scripts/indexnow.mjs` in sync. If the key rotates, update both.
