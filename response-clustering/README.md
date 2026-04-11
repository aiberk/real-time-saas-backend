# Response Clustering  -  K-Means on Embeddings in a Serverless Function

> **Origin:** Selected code from shipped production software

## Problem

Users collect free-text responses from field workers (hazard reports, equipment notes, issue descriptions). With hundreds of responses, they need to see patterns  -  not scroll through a list. Traditional keyword matching misses semantic similarity ("broken valve" and "valve malfunction" should cluster together).

## Solution

A Deno edge function that implements K-Means clustering from scratch using OpenAI embeddings:

1. **Embed**  -  Send all text responses to `text-embedding-3-small` (cheap: ~$0.02 per 1M tokens)
2. **Cluster**  -  Run K-Means locally in the edge function (free, no API call)
3. **Label**  -  Auto-generate cluster labels from representative responses
4. **Cache**  -  Store results in `response_analysis_cache` to avoid re-computation

### K-Means Implementation

Full implementation with:

- Random centroid initialization from data points
- Cosine similarity (not Euclidean  -  better for high-dimensional embeddings)
- Convergence detection (stops when no assignments change)
- Configurable max iterations (default 50)

### Representative Response Selection

For each cluster, finds the response closest to the centroid:

1. Calculate cluster centroid (mean of all member embeddings)
2. Sort members by cosine similarity to centroid
3. Return top N as representative examples

### Auto-Labeling

Generates human-readable cluster labels by:

1. Extracting words from representative responses
2. Filtering stop words and short words
3. Counting frequency
4. Joining top 3 keywords with "&"

Example: responses about "broken pipe", "leaking pipe", "pipe burst" → label: "Pipe & Broken & Leak"

### Adaptive Cluster Count

```typescript
const k = Math.min(Math.max(3, Math.floor(responses.length / 5)), 6);
```

- Minimum 3 clusters, maximum 6
- Scales with response count (1 cluster per 5 responses)
- Requires minimum 3 responses to analyze

## Key Design Decisions

- **Embeddings + local clustering**  -  Embeddings are cheap ($0.02/1M tokens), clustering is free. No expensive GPT call needed for categorization.
- **Cosine similarity over Euclidean**  -  Embedding vectors are high-dimensional; cosine similarity captures semantic direction regardless of magnitude.
- **Per-timer analysis**  -  Each step in a runbook gets its own clustering, so "hazard reports" don't mix with "equipment status" responses.
- **Cache with upsert**  -  Results cached per (sequence_id, timer_id) pair, refreshed on demand.

## Concepts Demonstrated

- K-Means clustering algorithm implementation
- Cosine similarity for vector comparison
- OpenAI embeddings API integration
- Serverless ML pipeline (embed → cluster → label → cache)
- Adaptive parameter selection based on data size