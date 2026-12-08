import type { MemberCommunicationPreferencesSnapshot } from "./member-communication-preferences-model";
import type { MemberBadge } from "./badge-model";
import type {
  AccountState,
  ArtifactState,
  BillingState,
  BlockState,
  CircleState,
  FoundationsState,
  ProgramState,
} from "@/lib/platform/model";

export type AdministrativeOnboardingState =
  | "not_started"
  | "in_progress"
  | "completed";

export type MembershipStandingState =
  | "pre_active"
  | "active"
  | "paused"
  | "cancellation_requested"
  | "inactive"
  | "alumni";

export type MemberCapability =
  | "onboarding.read"
  | "onboarding.write"
  | "account.read"
  | "artifacts.read"
  | "artifacts.write"
  | "circle.read"
  | "experiences.member"
  | "foundations.revisit"
  | "foundations.summary"
  | "foundations.write"
  | "home.read"
  | "learn.read"
  | "profile.read"
  | "profile.write"
  | "updates.read";

export type MemberAccessMode =
  | "entry"
  | "onboarding"
  | "full"
  | "limited"
  | "alumni"
  | "suspended";

export type MemberAccessPolicy = {
  accessEndsAt: string | null;
  capabilities: readonly MemberCapability[];
  mode: MemberAccessMode;
  reason: string | null;
};

export type MemberIdentity = {
  registrationHeld?: boolean;
  /** Derived on the server from current operator grants, never from a form. */
  membershipFunding?: "self" | "operator" | "complimentary" | "couple";
  accountState: AccountState;
  administrativeOnboardingState: AdministrativeOnboardingState;
  authUserId: string;
  billingState: BillingState;
  cancellationEffectiveAt: string | null;
  email: string;
  foundationsState: FoundationsState;
  /** Server-derived Circle reveal eligibility; never marks Foundations complete. */
  circleRevealed?: boolean;
  memberId: string;
  personId: string;
  programState: ProgramState;
  standingState: MembershipStandingState;
};

export type MemberNextAction = {
  body: string;
  href: string;
  kind:
    | "account"
    | "artifact"
    | "billing"
    | "circle"
    | "experience"
    | "foundations"
    | "onboarding"
    | "timeline"
    | "updates";
  title: string;
};

export type FoundationRequirementSummary = {
  activeCircle: {
    completed: boolean;
    name: string | null;
  };
  futureLetter: {
    completed: boolean;
    completedAt: string | null;
  };
  moments: {
    completed: number;
    total: number;
  };
  timeline: {
    completed: boolean;
    completedAt: string | null;
    entryCount: number;
  };
};

export type FoundationSummary = {
  progressPercent: number;
  requirements: FoundationRequirementSummary;
  state: FoundationsState;
};

export type PrivacySafePersonSummary = {
  avatarUrl: string | null;
  bio: string | null;
  buildingNow: string | null;
  displayName: string;
  email: string | null;
  id: string;
  isSelf: boolean;
  location: string | null;
  memberTag: string | null;
  phone: string | null;
  publicProfileHref?: string | null;
};

export type MemberExperienceSummary = {
  audienceLabel: string;
  detailHref: string;
  endsAt: string | null;
  id: string;
  kind: string;
  locationLabel: string | null;
  meetingUrl: string | null;
  registrationHref: string | null;
  registrationState:
    | "available"
    | "cancelled"
    | "closed"
    | "external"
    | "none"
    | "registered"
    | "waitlisted";
  startsAt: string;
  summary: string | null;
  timezone: string;
  title: string;
};

export type MemberArtifactSummary = {
  acquisitionType: "earned" | "gifted" | "purchased";
  artifactState: ArtifactState;
  awardId: string;
  description: string | null;
  earnedAt: string;
  earnedReason: string;
  fulfilledAt: string | null;
  imageUrl: string | null;
  inputRequired: boolean;
  name: string;
  product: {
    href: string | null;
    imageAlt: string | null;
    imageUrl: string | null;
    name: string | null;
    productGid: string;
    productHandle: string;
    provider: "shopify";
  } | null;
  trackingUrl: string | null;
};

export type MemberAnnouncementSummary = {
  body: string;
  href: string | null;
  id: string;
  publishedAt: string;
  title: string;
};

/** The signed-in member's durable record; never a shared directory payload. */
export type MemberRecordSummary = {
  milestones: Array<{
    id: string;
    type: string;
    title: string;
    occurredAt: string;
  }>;
  attendedExperiences: Array<{
    id: string;
    title: string;
    kind: string;
    startsAt: string;
    timezone: string;
    locationLabel: string | null;
    attendanceState: "attended" | "credited";
    recordedAt: string;
  }>;
  /** Full record counts, independent of the bounded recent item lists. */
  totals: {
    milestones: number;
    attendedExperiences: number;
    creditedExperiences: number;
    artifacts: number;
  };
};

export type MemberHomeSnapshot = {
  badges?: MemberBadge[];
  access: MemberAccessPolicy;
  announcement: MemberAnnouncementSummary | null;
  artifact: MemberArtifactSummary | null;
  artifacts: MemberArtifactSummary[];
  avatarUrl: string | null;
  blockName: string | null;
  circleMembers: PrivacySafePersonSummary[];
  circleName: string | null;
  displayName: string;
  foundations: FoundationSummary;
  identity: MemberIdentity;
  memberNumber: number | null;
  memberSince: string | null;
  nextAction: MemberNextAction;
  nextExperience: MemberExperienceSummary | null;
  nextMeeting: MemberExperienceSummary | null;
  profile: {
    bio: string | null;
    buildingNow: string | null;
    directoryStatus: MemberDirectoryPreferences["directoryStatus"];
    displayName: string;
    fullName: string | null;
    location: string | null;
    memberTag: string | null;
    preferredName: string | null;
    timezone: string | null;
  };
  record?: MemberRecordSummary;
  unreadUpdates: number;
  upcomingExperiences: MemberExperienceSummary[];
};

/** Only the content rendered by the member's profile home. */
export type MemberProfileHomeSnapshot = Pick<MemberHomeSnapshot,
  "access" | "avatarUrl" | "badges" | "displayName" | "identity" | "memberNumber" | "memberSince" | "profile"
>;

export type MemberDirectoryPreferences = {
  avatarVisible: boolean;
  bioVisible: boolean;
  buildingVisible: boolean;
  directoryStatus: "circle_visible" | "hidden";
  emailScope: "circle" | "none";
  locationVisible: boolean;
  phoneScope: "circle" | "none";
  version: number;
};

export type MemberProfileSnapshot = {
  revision: string;
  access: MemberAccessPolicy;
  directory: {
    avatarUrl: string | null;
    bio: string | null;
    buildingNow: string | null;
    displayName: string;
    fullName: string;
    city: string | null;
    state: string | null;
    location: string | null;
    memberTag: string | null;
    preferredName: string | null;
    timezone: string | null;
    websiteUrl: string | null;
  };
  email: string;
  foundationsState: FoundationsState;
  memberId: string;
  privateProfile: {
    accessibilityNotes: string | null;
    apparelSizing: Record<string, unknown> | null;
    birthDate: string | null;
    fulfillmentAddress: Record<string, unknown> | null;
    legalName: string | null;
    mobile: string | null;
  };
  preferences: MemberDirectoryPreferences;
};

export type MemberOnboardingSnapshot = {
  communicationPreferences?: MemberCommunicationPreferencesSnapshot;
  billingState: BillingState;
  membershipFunding?: "self" | "operator" | "complimentary" | "couple";
  agreement: {
    acceptanceId: string | null;
    acceptedAt: string | null;
    body: string | null;
    id: string | null;
    publishedAt: string | null;
    receiptId: string | null;
    title: string | null;
    version: string | null;
  };
  completedAt: string | null;
  email: string;
  profile: Pick<
    MemberProfileSnapshot["privateProfile"],
    | "apparelSizing"
    | "birthDate"
    | "fulfillmentAddress"
    | "legalName"
    | "mobile"
  > & {
    avatarUrl: string | null;
    memberTag: string | null;
    preferredName: string | null;
  };
  requiredFieldsComplete: boolean;
  state: AdministrativeOnboardingState;
};

export type MemberCircleSnapshot = {
  availableCircles?: Array<{ id: string; name: string }>;
  revealStatus?: "locked" | "revealed";
  access: MemberAccessPolicy;
  block: {
    id: string;
    name: string;
    status: BlockState;
  } | null;
  circle: {
    id: string;
    name: string;
    status: CircleState;
    story?: string | null;
  } | null;
  communication: {
    chatHref: string | null;
    chatState: "ready" | "unavailable";
  };
  shaper: PrivacySafePersonSummary | null;
  meetings: MemberExperienceSummary[];
  members: PrivacySafePersonSummary[];
  resources: Array<{
    description: string | null;
    href: string;
    id: string;
    label: string;
  }>;
};

export type MemberExperiencesSnapshot = {
  access: MemberAccessPolicy;
  past: MemberExperienceSummary[];
  upcoming: MemberExperienceSummary[];
};

export type MemberLearningResourceSummary = {
  captionsUrl: string | null;
  collectionName: string | null;
  durationLabel: string | null;
  featured: boolean;
  href: string;
  id: string;
  presenter: string | null;
  publishedAt: string;
  resourceType: "article" | "audio" | "download" | "external_link" | "video";
  summary: string | null;
  thumbnailUrl: string | null;
  title: string;
  videoUrl: string | null;
};

export type MemberLearningSnapshot = {
  access: MemberAccessPolicy;
  collections: Array<{
    description: string | null;
    id: string;
    name: string;
    resources: MemberLearningResourceSummary[];
    slug: string;
  }>;
  uncollected: MemberLearningResourceSummary[];
};

export type MemberLearningResourceDetail = {
  access: MemberAccessPolicy;
  bodyMarkdown: string | null;
  captionsUrl: string | null;
  collectionName: string | null;
  durationLabel: string | null;
  externalUrl: string | null;
  featured: boolean;
  presenter: string | null;
  publishedAt: string;
  resourceType: MemberLearningResourceSummary["resourceType"];
  slug: string;
  storageBucket: string | null;
  storagePath: string | null;
  summary: string | null;
  thumbnailUrl: string | null;
  title: string;
  version: number;
  videoUrl: string | null;
};

export type MemberArtifactsSnapshot = {
  access: MemberAccessPolicy;
  awards: MemberArtifactSummary[];
};

export type MemberUpdateItem = {
  actionLabel?: string | null;
  body: string;
  href: string | null;
  id: string;
  kind: "announcement" | "notification";
  publishedAt: string;
  readAt: string | null;
  title: string;
};

export type MemberUpdatesSnapshot = {
  access: MemberAccessPolicy;
  items: MemberUpdateItem[];
  unreadCount: number;
};

export type MemberAccountSnapshot = {
  membershipFunding?: "self" | "operator" | "complimentary" | "couple";
  access: MemberAccessPolicy;
  agreement: {
    acceptedAt: string | null;
    receiptId: string | null;
    title: string | null;
    version: string | null;
  };
  billingState: BillingState;
  subscription: {
    cancelAtPeriodEnd: boolean;
    cancelAt: string | null;
    currentPeriodEnd: string | null;
    status: string;
  } | null;
  email: string;
  standingState: MembershipStandingState;
};

export type MemberTimelineEntry = {
  details: string | null;
  /** Private Foundations reflection; never part of the public Journal projection. */
  meaning?: string | null;
  belief?: string | null;
  presentImpact?: string | null;
  perspective?: string | null;
  id: string;
  month?: number | null;
  position: number;
  title: string;
  year: number;
};

export type MemberTimelineSnapshot = {
  access: MemberAccessPolicy;
  completedAt: string | null;
  entries: MemberTimelineEntry[];
  revision: string;
};
