# Owner actions (one page)

What only Victor can do. Everything else (collecting leads, recording money
from receipts, ranking, deploying) runs without him. Dashboard:
`https://aimoney.pages.dev`, which opens on the Today tab.

## 1. Enter the admin token once per browser

Today shows your money and where you apply, so it is private. Press **Admin**
(or **Enter admin token** on Today) and paste the `ADMIN_TOKEN` value from
`C:/coding-projects/business-apps/aimoney/.dev.vars`. That file stays on this
laptop and is never committed. The browser keeps the token, so this is a
one-time step; on the phone, type it in its browser the same way. Never send
the token by mail or chat.

If Today says the token was refused (401), or the daily report says the cockpit
push got HTTP 401, the copy in `.dev.vars` no longer matches the live one. Ask
Claude to rotate it (Pages, worker and `.dev.vars` together), then enter the
new one.

## 2. Check Today every day (two minutes)

- **Money received**: this month, last month and all time, by source. Only
  money with a receipt counts. The daily income loop records payouts from your
  mail and Lemon Squeezy sales by itself. If money lands where it cannot see,
  for example a bank transfer from a consulting client, press **Record money**
  and name the receipt (invoice number or bank reference).
- **Paid work to pick up**: best first, with pay as the listing states it and
  a link. The loop's daily report in Claude leads with the same money line and
  the top 5.

## 3. Apply to the top leads yourself

Open the link and apply by hand, in your own words: one account per platform,
no AI in tests, assessments or interviews. Then press **Applied**, or **Skip**
if it is not for you, so the list stays clean; later **Doing**, **Won** or
**Lost**. Won records no money: the payout does, when it arrives with its
receipt. Before any paid side work, check the side-job clause (bierverv) in
your employment contract.

## 4. One time: the DataAnnotation applications

Log in at `https://app.dataannotation.tech` (your account since 24 Aug; never
make a second one) and take the starter assessments by hand, each in its own
quiet block of one to two hours. Each allows one attempt only, with no AI help.

1. Norwegian (bilingual), your strongest, first.
2. Russian (bilingual).
3. Software engineer (programming), on another day; pick Python if you can
   choose.

Tips and the profile answers are in
`C:/coding-projects/_plans/2026-10-12/money-now/application-pack.md`. After a
pass the projects appear on the dashboard and pay goes to PayPal; the daily
loop records the payouts.

## 5. Optional: two keys for the worker

- **GitHub token**, secret `GITHUB_TOKEN`: a fine-grained personal access
  token with read-only access to public repositories, so GitHub's limit for
  anonymous requests does not cut the bounty search short.
- **Doffin API key**: Norwegian public tenders straight from Doffin. Sign up
  in Doffin's API portal, `https://dof-notices-prod-api.developer.azure-api.net`,
  and create a subscription; its key is what a Doffin source in the worker
  needs. Until the worker has one, Doffin tenders reach Today through
  demand-watch in the daily loop.

Add each one yourself as a worker secret: in
`C:/coding-projects/business-apps/aimoney` run
`npx wrangler secret put GITHUB_TOKEN --config worker/wrangler.toml` (for
Doffin, the secret name its source gives in `worker/wrangler.toml`) and paste
the value when wrangler asks. Never put a key in a chat, a file or the repo.

## What you never need to do

- Run scripts, deploy, or touch D1 and Cloudflare: Claude does that, with your
  OK where it matters.
- Type in money the loop already sees (payouts in your mail, Lemon Squeezy
  sales), or any amount without a receipt.
- Look for leads on Mercor, Alignerr, User Interviews, GitHub bounties, Kons
  or Finn: the worker collects them. Study invites, relevant demand-watch
  tenders and the freelance lists come in through the daily loop.
- Vet ideas: the old idea board's research agent is paused and its review
  queue is empty.
- Switch anything off: nothing here applies, signs up, sends or posts for you.
