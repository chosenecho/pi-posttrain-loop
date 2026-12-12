export const DEFAULT_WEIMINGZI_RELEASE_REPO = "chosenecho/weimingzi_archive";
export const DEFAULT_WEIMINGZI_RELEASE_TAG = "polished-base-2017.12.14-2026.11.26-r4";

export interface ReleaseAssetManifest {
  readonly name: string;
  readonly module: string;
  readonly group: string;
  readonly kind: string;
  readonly tier?: string;
  readonly files: number;
  readonly raw_bytes: number;
  readonly archive_bytes: number;
  readonly sha256: string;
}

export interface ReleaseManifest {
  readonly schema_version: number;
  readonly db_schema_version?: number;
  readonly release_type?: string;
  readonly tag: string;
  readonly repo: string;
  readonly modules: string[];
  readonly groups: string[];
  readonly date_range?: { start: string; end: string };
  readonly created_at_utc?: string;
  readonly total_archive_bytes?: number;
  readonly total_raw_bytes?: number;
  readonly assets: ReleaseAssetManifest[];
}

export interface PolishedSourceDoc {
  readonly id: number;
  readonly sourceGroup: string;
  readonly videoId: string;
  readonly videoKey: string;
  readonly uploadDate: string | null;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly durationSec: number | null;
  readonly partCount?: number;
  readonly polishedMdPath: string;
  readonly status: string;
  readonly outputChars: number;
  readonly outputBytes: number;
  readonly outputSha256: string;
  readonly auditHigh: number;
  readonly revisionFailed: number;
  readonly content: string;
  readonly contentSha256: string;
}

export type DedupeReason = "exact_duplicate" | "near_duplicate" | "contained_clip";

export interface ClusterEdge {
  readonly docA: number;
  readonly docB: number;
  readonly kind: "multi_p" | "exact_duplicate" | "near_duplicate" | "contained_clip" | "partial_overlap";
  readonly jaccard?: number;
  readonly containment?: number;
  readonly sharedKgrams?: number;
}

export interface ClusteredDoc {
  readonly doc: PolishedSourceDoc;
  readonly clusterId: string;
  readonly clusterKey: string;
  readonly clusterSize: number;
  readonly kept: boolean;
  readonly dedupeReason: DedupeReason | null;
  readonly duplicateOfVideoId: string | null;
}

export interface ClusterSummary {
  readonly clusterId: string;
  readonly clusterKey: string;
  readonly memberCount: number;
  readonly keptCount: number;
  readonly dedupedCount: number;
  readonly videoIds: string[];
  readonly keptVideoIds: string[];
}

export interface ClusteringStats {
  readonly totalDocs: number;
  readonly totalClusters: number;
  readonly multiDocClusters: number;
  readonly keptDocs: number;
  readonly dedupedDocs: number;
  readonly dedupedByReason: Record<DedupeReason, number>;
  readonly edgesByKind: Record<ClusterEdge["kind"], number>;
  readonly dedupEnabled: boolean;
}

export interface CorpusDocumentRecord {
  readonly id: number;
  readonly sourceGroup: string;
  readonly videoId: string;
  readonly videoKey: string;
  readonly uploadDate: string | null;
  readonly title: string;
  readonly sourceUrl: string | null;
  readonly durationSec: number | null;
  readonly partCount: number;
  readonly sourcePath: string;
  readonly sourceStatus: string;
  readonly outputChars: number;
  readonly outputBytes: number;
  readonly outputSha256: string;
  readonly auditHigh: number;
  readonly revisionFailed: number;
  readonly content: string;
  readonly contentSha256: string;
  readonly clusterId: string;
  readonly clusterKey: string;
  readonly kept: boolean;
  readonly dedupeReason: DedupeReason | null;
  readonly duplicateOfVideoId: string | null;
  readonly docKind: DocKind | null;
  readonly usable: boolean | null;
  readonly excludeReason: ExcludeReason | null;
  readonly releaseTag: string | null;
  readonly ingestedAt: string;
}

export interface CorpusIngestRunRecord {
  readonly id: number;
  readonly sourceRepo: string | null;
  readonly sourceTag: string | null;
  readonly sourceDir: string;
  readonly totalDocs: number;
  readonly totalClusters: number;
  readonly keptDocs: number;
  readonly dedupedDocs: number;
  readonly insertedDocs: number;
  readonly updatedDocs: number;
  readonly unchangedDocs: number;
  readonly deletedDocs: number;
  readonly dedupEnabled: boolean;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly status: "running" | "completed" | "failed";
}

export type DocKind = "lecture" | "notice" | "music" | "invalid";

export type ExcludeReason = "duplicate" | "empty" | "music";

export interface CorpusCleaningSummary {
  readonly cleanedDocs: number;
  readonly uncleanedDocs: number;
  readonly usableDocs: number;
  readonly excludedDocs: number;
  readonly byDocKind: Record<DocKind, number>;
  readonly byExcludeReason: Record<ExcludeReason, number>;
  readonly lastCleanedAt: string | null;
}

export interface CorpusStatusSummary {
  readonly dbPath: string;
  readonly schemaVersion: string;
  readonly totalDocuments: number;
  readonly keptDocuments: number;
  readonly dedupedDocuments: number;
  readonly totalClusters: number;
  readonly totalEdges: number;
  readonly byGroup: Record<string, { total: number; kept: number; deduped: number }>;
  readonly byStatus: Record<string, { total: number; kept: number; deduped: number }>;
  readonly latestRun: CorpusIngestRunRecord | null;
  readonly cleaning: CorpusCleaningSummary | null;
}
