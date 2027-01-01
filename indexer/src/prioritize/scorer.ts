import type { RestaurantMatchHit } from './matcher.js';

export const HALF_LIFE_DAYS = 365.25;
export const UPVOTE_LOG_FACTOR = 0.35;

export interface ScoredRestaurantMention {
  restaurantId: number;
  priorityScore: number;
  redditThreadCount: number;
  effectiveThreads: number;
  totalUpvotes: number;
}

interface ThreadBucket {
  createdUtc: number;
  score: number;
  weight: number;
}

export function computeRecencyDecay(createdUtc: number, nowSec: number): number {
  const ageDays = Math.max(0, (nowSec - createdUtc) / 86_400);
  return Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

export class MentionScoreAccumulator {
  private readonly byRestaurant = new Map<number, Map<string, ThreadBucket>>();

  public addHits(hits: Iterable<RestaurantMatchHit>): void {
    for (const hit of hits) {
      let threadMap = this.byRestaurant.get(hit.restaurantId);
      if (!threadMap) {
        threadMap = new Map<string, ThreadBucket>();
        this.byRestaurant.set(hit.restaurantId, threadMap);
      }

      const prev = threadMap.get(hit.threadId);
      if (!prev) {
        threadMap.set(hit.threadId, {
          createdUtc: hit.createdUtc,
          score: Math.max(0, hit.score),
          weight: hit.weight,
        });
      } else {
        if (hit.weight > prev.weight) {
          prev.weight = hit.weight;
        }
        if (hit.score > prev.score) {
          prev.score = hit.score;
        }
        if (hit.createdUtc > prev.createdUtc) {
          prev.createdUtc = hit.createdUtc;
        }
      }
    }
  }

  public computeScores(
    nowSec = Math.floor(Date.now() / 1000),
  ): ScoredRestaurantMention[] {
    const out: ScoredRestaurantMention[] = [];

    for (const [restaurantId, threadMap] of this.byRestaurant.entries()) {
      let effectiveThreads = 0;
      let totalUpvotes = 0;

      for (const bucket of threadMap.values()) {
        const decay = computeRecencyDecay(bucket.createdUtc, nowSec);
        effectiveThreads += bucket.weight * decay;
        totalUpvotes += Math.max(0, bucket.score);
      }

      const rawPriority =
        effectiveThreads * (1 + UPVOTE_LOG_FACTOR * Math.log1p(totalUpvotes));
      const priorityScore = Math.round(rawPriority * 10_000) / 10_000;

      out.push({
        restaurantId,
        priorityScore,
        redditThreadCount: threadMap.size,
        effectiveThreads: Math.round(effectiveThreads * 10_000) / 10_000,
        totalUpvotes,
      });
    }

    return out.sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) {
        return b.priorityScore - a.priorityScore;
      }
      if (b.redditThreadCount !== a.redditThreadCount) {
        return b.redditThreadCount - a.redditThreadCount;
      }
      return a.restaurantId - b.restaurantId;
    });
  }
}

export function scoreRestaurantMentions(
  hits: Iterable<RestaurantMatchHit>,
  nowSec = Math.floor(Date.now() / 1000),
): ScoredRestaurantMention[] {
  const acc = new MentionScoreAccumulator();
  acc.addHits(hits);
  return acc.computeScores(nowSec);
}
