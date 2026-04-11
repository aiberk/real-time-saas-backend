// Analyze Responses - Embeddings + K-Means clustering
// Uses OpenAI embeddings (cheap) + local clustering (free)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { generateLabel } from "./generate-label.ts";

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

interface ClusterResult {
  label: string;
  count: number;
  representative_responses: string[];
}

interface AnalysisResult {
  method: string;
  generated_at: string;
  clusters: ClusterResult[];
  overall_insight: string | null;
}

// Get embeddings from OpenAI (batched to stay under the 2048-input limit)
const EMBEDDING_BATCH_SIZE = 2048;

async function getEmbeddings(texts: string[]): Promise<number[][]> {
  const allEmbeddings: number[][] = [];

  for (let i = 0; i < texts.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBEDDING_BATCH_SIZE);
    const response = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "text-embedding-3-small",
        input: batch,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`OpenAI API error: ${error}`);
    }

    const data = await response.json();
    allEmbeddings.push(
      ...data.data.map((d: { embedding: number[] }) => d.embedding),
    );
  }

  return allEmbeddings;
}

// Cosine similarity between two vectors
function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Check if all embeddings are effectively identical
function allEmbeddingsIdentical(embeddings: number[][]): boolean {
  return embeddings.every((e) => cosineSimilarity(e, embeddings[0]) > 0.9999);
}

// K-Means clustering with dead-centroid re-init & centroid normalization
// Returns both assignments and final centroids to avoid redundant recalculation
function kMeans(
  embeddings: number[][],
  k: number,
  maxIterations = 50,
): { assignments: number[]; centroids: number[][] } {
  const n = embeddings.length;
  const dim = embeddings[0].length;

  // Initialize centroids randomly (unique indices)
  const centroids: number[][] = [];
  const usedIndices = new Set<number>();
  while (centroids.length < k) {
    const idx = Math.floor(Math.random() * n);
    if (!usedIndices.has(idx)) {
      usedIndices.add(idx);
      centroids.push([...embeddings[idx]]);
    }
  }

  const assignments = new Array(n).fill(0);

  for (let iter = 0; iter < maxIterations; iter++) {
    // Assignment step
    let changed = false;
    for (let i = 0; i < n; i++) {
      let bestCluster = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < k; c++) {
        const sim = cosineSimilarity(embeddings[i], centroids[c]);
        if (sim > bestSim) {
          bestSim = sim;
          bestCluster = c;
        }
      }
      if (assignments[i] !== bestCluster) {
        assignments[i] = bestCluster;
        changed = true;
      }
    }

    if (!changed) break;

    // Update step — single pass over all points (no intermediate arrays)
    const clusterSums = Array.from({ length: k }, () => new Array(dim).fill(0));
    const clusterCounts = new Array(k).fill(0);
    for (let i = 0; i < n; i++) {
      const c = assignments[i];
      clusterCounts[c]++;
      for (let d = 0; d < dim; d++) {
        clusterSums[c][d] += embeddings[i][d];
      }
    }

    for (let c = 0; c < k; c++) {
      if (clusterCounts[c] === 0) {
        // Dead centroid — re-initialize to a random data point
        centroids[c] = [...embeddings[Math.floor(Math.random() * n)]];
        continue;
      }

      // Re-normalize to unit length (embeddings are unit-normalized)
      const magnitude = Math.sqrt(
        clusterSums[c].reduce((sum, val) => sum + val * val, 0),
      );
      centroids[c] = clusterSums[c].map((v) => v / (magnitude || 1));
    }
  }

  return { assignments, centroids };
}

// Find representative responses (closest to pre-computed centroid)
function findRepresentatives(
  responses: string[],
  embeddings: number[][],
  assignments: number[],
  centroids: number[][],
  k: number,
  count = 2,
): Map<number, string[]> {
  const result = new Map<number, string[]>();

  for (let c = 0; c < k; c++) {
    const clusterIndices = assignments
      .map((a, i) => (a === c ? i : -1))
      .filter((i) => i >= 0);

    if (clusterIndices.length === 0) {
      result.set(c, []);
      continue;
    }

    // Sort by similarity to the already-computed centroid
    const sorted = clusterIndices
      .map((idx) => ({
        idx,
        sim: cosineSimilarity(embeddings[idx], centroids[c]),
      }))
      .sort((a, b) => b.sim - a.sim);

    result.set(
      c,
      sorted.slice(0, count).map((s) => responses[s.idx]),
    );
  }

  return result;
}

Deno.serve(async (req) => {
  // Handle CORS
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { sequence_id, timer_id } = await req.json();

    if (!sequence_id) {
      return new Response(JSON.stringify({ error: "sequence_id required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Auth check
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Authorization required" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseUser = createClient(
      SUPABASE_URL,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } },
    );

    const {
      data: { user },
      error: authError,
    } = await supabaseUser.auth.getUser();
    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Invalid token" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Use service role for data access
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

    // Verify ownership
    const { data: sequence } = await supabase
      .from("sequences")
      .select("id, owner_id, sequence_name")
      .eq("id", sequence_id)
      .single();

    if (!sequence) {
      return new Response(JSON.stringify({ error: "Sequence not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get user's internal ID
    const { data: userData } = await supabase
      .from("users")
      .select("id")
      .eq("auth_user_id", user.id)
      .single();

    if (!userData || sequence.owner_id !== userData.id) {
      return new Response(JSON.stringify({ error: "Access denied" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Get timers to analyze
    let timerQuery = supabase
      .from("sequence_timers")
      .select("id, title")
      .eq("sequence_id", sequence_id);

    if (timer_id) {
      timerQuery = timerQuery.eq("id", timer_id);
    }

    const { data: timers } = await timerQuery;

    if (!timers || timers.length === 0) {
      return new Response(JSON.stringify({ error: "No timers found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // FIX: Fetch all events for the sequence at once (avoids N+1 queries)
    const { data: allEvents } = await supabase
      .from("viewer_events")
      .select("event_data")
      .eq("sequence_id", sequence_id)
      .in("event_type", ["action_step_answer", "input_submitted"])
      .limit(5000);

    // Group events by timer ID in memory
    const responsesByTimer: Record<string, string[]> = {};
    for (const event of allEvents || []) {
      const tId =
        event.event_data?.stepId ||
        event.event_data?.timer_id ||
        event.event_data?.timerId;
      const val = event.event_data?.value;
      if (tId && typeof val === "string" && val.trim().length > 0) {
        if (!responsesByTimer[tId]) responsesByTimer[tId] = [];
        responsesByTimer[tId].push(val);
      }
    }

    // Process all timers in parallel
    const analysisPromises = timers.map(async (timer) => {
      const responses = (responsesByTimer[timer.id] || []).slice(0, 100);

      if (responses.length < 3) {
        return {
          id: timer.id,
          responses_count: responses.length,
          analysis: {
            method: "insufficient_data",
            generated_at: new Date().toISOString(),
            clusters: [],
            overall_insight:
              "Not enough responses to analyze (minimum 3 required)",
          } as AnalysisResult,
        };
      }

      // Get embeddings
      const embeddings = await getEmbeddings(responses);

      // If all embeddings are identical, force k=1 to avoid empty ghost clusters
      const k = allEmbeddingsIdentical(embeddings)
        ? 1
        : Math.min(Math.max(3, Math.floor(responses.length / 5)), 6);

      // Run K-means (returns centroids so we don't recalculate them)
      const { assignments, centroids } = kMeans(embeddings, k);

      // Find representatives using pre-computed centroids
      const representatives = findRepresentatives(
        responses,
        embeddings,
        assignments,
        centroids,
        k,
      );

      // Build clusters — label calls run in parallel via Promise.all
      const clusterResults = await Promise.all(
        Array.from({ length: k }, (_, c) => c)
          .filter((c) => assignments.some((a) => a === c))
          .map(async (c) => {
            const reps = representatives.get(c) || [];
            return {
              label: await generateLabel(reps),
              count: assignments.filter((a) => a === c).length,
              representative_responses: reps,
            } as ClusterResult;
          }),
      );

      // Sort by count descending
      clusterResults.sort((a, b) => b.count - a.count);

      return {
        id: timer.id,
        responses_count: responses.length,
        analysis: {
          method: "embeddings-kmeans",
          generated_at: new Date().toISOString(),
          clusters: clusterResults,
          overall_insight: null,
        } as AnalysisResult,
      };
    });

    const resolvedResults = await Promise.all(analysisPromises);

    // Build results record and cache in parallel
    const results: Record<string, AnalysisResult> = {};
    const cachePromises = resolvedResults.map((r) => {
      results[r.id] = r.analysis;

      if (r.analysis.method === "insufficient_data") return Promise.resolve();

      return supabase.from("response_analysis_cache").upsert(
        {
          sequence_id,
          timer_id: r.id,
          response_count: r.responses_count,
          analysis: r.analysis,
          model: "text-embedding-3-small",
        },
        { onConflict: "sequence_id,timer_id" },
      );
    });
    await Promise.all(cachePromises);

    return new Response(
      JSON.stringify({
        sequence_id,
        sequence_name: sequence.sequence_name,
        analysis: results,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (error) {
    console.error("Analysis error:", error);
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
