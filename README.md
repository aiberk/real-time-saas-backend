# Real-Time SaaS Backend

> **Origin:** Selected code from shipped production software

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3FCF8E?style=flat&logo=supabase&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat&logo=postgresql&logoColor=white)
![Stripe](https://img.shields.io/badge/Stripe-008CDD?style=flat&logo=stripe&logoColor=white)
![Twilio](https://img.shields.io/badge/Twilio-F22F46?style=flat&logo=twilio&logoColor=white)
![OpenAI](https://img.shields.io/badge/OpenAI-412991?style=flat&logo=openai&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-000000?style=flat&logo=vercel&logoColor=white)

Selected code from a collaborative timer/runbook platform with real-time sync, SMS-based task management, AI-powered analytics, and Stripe billing.

## Tech Stack

TypeScript, Supabase (PostgreSQL + Auth + RLS), Deno Edge Functions, Twilio, Stripe, OpenAI, Vercel

## What's Inside

| Folder                                             | What It Shows                                                               |
| :------------------------------------------------- | :-------------------------------------------------------------------------- |
| [event-buffering-system](./event-buffering-system) | Write buffering with chunked flush, failure recovery, and event aggregation |
| [auto-adapt-algorithm](./auto-adapt-algorithm)     | Constrained time redistribution across timers with 3 distribution modes     |
| [brand-audit-pipeline](./brand-audit-pipeline)     | Multi-source scraping, AI comparison, cost tracking, PDF generation         |
| [timer-state-machine](./timer-state-machine)       | Complex React state machine with versioned persistence and auto-adapt       |
| [api-security](./api-security)                     | Auth + rate limiting + input validation for serverless endpoints            |
| [sms-state-machine](./sms-state-machine)           | Conversational task routing via Twilio  -  15+ input types, queue management  |
| [compliance-reporting](./compliance-reporting)     | Unified audit trail across web + SMS channels in a single PL/pgSQL RPC      |
| [response-clustering](./response-clustering)       | K-Means clustering on OpenAI embeddings in an edge function                 |
| [organization-analytics](./organization-analytics) | Cross-sequence analytics engine with composable RPCs                        |
| [ai-business-insights](./ai-business-insights)     | GPT-4 operational analysis with structured prompts and 24h caching          |
| [sms-data-model](./sms-data-model)                 | Session lock, priority queue, audit trail  -  partial unique indexes + RPCs   |
| [stripe-webhook](./stripe-webhook)                 | Manual HMAC-SHA256 verification + full subscription lifecycle handling      |

Each folder has its own README with problem, solution, and design decisions.