export type OpsAcademyStatus = "draft" | "published" | "retired" | "unpublished";

export type OpsAcademyAudienceKind = "all_members" | "block" | "circle";

export type OpsAcademyAudience = {
  id: string | null;
  kind: OpsAcademyAudienceKind;
  label: string;
};

export type OpsAcademyCollection = {
  collectionId: string;
  name: string;
  position: number;
  publishedAt: string | null;
  resourceCount: number;
  revision: number;
  slug: string;
  status: OpsAcademyStatus;
  summary: string | null;
};

export type OpsAcademyResourceSummary = {
  audiences: OpsAcademyAudience[];
  collectionId: string | null;
  collectionName: string | null;
  contentType: string;
  currentVersion: number | null;
  hasUnpublishedChanges: boolean;
  latestVersion: number;
  position: number;
  publishedAt: string | null;
  resourceId: string;
  revision: number;
  slug: string;
  status: OpsAcademyStatus;
  summary: string | null;
  thumbnailUrl: string | null;
  title: string;
};

export type OpsAcademySnapshot = {
  canManage: boolean;
  collections: OpsAcademyCollection[];
  counts: Record<OpsAcademyStatus, number>;
  resources: OpsAcademyResourceSummary[];
};

/** Keep the teaching sequence stable when a lesson is edited or republished. */
export function sortOpsAcademyResources(
  resources: readonly OpsAcademyResourceSummary[],
  collections: readonly Pick<OpsAcademyCollection, "collectionId" | "name" | "position">[],
): OpsAcademyResourceSummary[] {
  const collectionOrder = new Map(collections.map((collection) => [collection.collectionId, collection]));
  const compareText = (left: string, right: string) => left.localeCompare(right, "en", { numeric: true, sensitivity: "base" });
  return [...resources].sort((left, right) => {
    const leftCollection = left.collectionId ? collectionOrder.get(left.collectionId) : undefined;
    const rightCollection = right.collectionId ? collectionOrder.get(right.collectionId) : undefined;
    return (leftCollection?.position ?? Number.MAX_SAFE_INTEGER) - (rightCollection?.position ?? Number.MAX_SAFE_INTEGER)
      || compareText(leftCollection?.name ?? left.collectionName ?? "", rightCollection?.name ?? right.collectionName ?? "")
      || left.position - right.position
      || compareText(left.title, right.title)
      || compareText(left.resourceId, right.resourceId);
  });
}

export type OpsAcademyResourceDraft = OpsAcademyResourceSummary & {
  bodyText: string | null;
  captionsUrl: string | null;
  durationLabel: string | null;
  externalUrl: string | null;
  featured: boolean;
  presenter: string | null;
  videoUrl: string | null;
};

export type OpsAcademyReferenceOptions = {
  blocks: Array<{ id: string; label: string }>;
  circles: Array<{ id: string; label: string }>;
  collections: Array<{ id: string; label: string; status: OpsAcademyStatus }>;
};

export type OpsAcademyEditorData = {
  canManage: boolean;
  options: OpsAcademyReferenceOptions;
  resource: OpsAcademyResourceDraft;
};
