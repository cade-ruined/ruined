"use client";

import Image from "next/image";
import Link from "next/link";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { Product } from "@/data/products";
import type { Project } from "@/data/projects";
import type { StudioEvent } from "@/data/events";
import { EXPLORE_ROOMS, type ExploreRoom } from "@/data/navigation";
import { catalogNotice, type CatalogStatus } from "@/lib/store/catalog";
import { getProductColorHref } from "@/lib/store/product-colors";
import JourneyQuickBuy from "./JourneyQuickBuy";
import ProductPrice, { StoreSaleNotice } from "@/components/store/ProductPrice";

const JOURNEY_GRID_CLASS =
  "grid grid-cols-3 gap-1 border border-white/25 bg-black/75 p-1 shadow-[7px_8px_0_rgba(0,0,0,0.5)] sm:gap-1.5 sm:p-1.5";
const JOURNEY_CARD_CLASS =
  "group relative aspect-[4/5] overflow-hidden bg-black/85 text-[var(--color-bone)] ring-1 ring-inset ring-white/15";

function formatJourneyShipDate(value: string): string {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00Z`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    timeZone: "UTC",
  }).format(date);
}

function requestWalkRoom(
  event: ReactMouseEvent<HTMLAnchorElement>,
  hash: string
) {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  const room = EXPLORE_ROOMS.find((candidate) => candidate.hash === hash);
  if (!room) return;

  const request = new CustomEvent("ruined:home-scene-request", {
    cancelable: true,
    detail: { hash: room.hash, index: room.sceneIndex },
  });
  if (!window.dispatchEvent(request)) event.preventDefault();
}

export function JourneySectionHero({
  room,
  headingId,
  showPosition = false,
  ctaHref,
  ctaLabel,
}: {
  room: ExploreRoom;
  headingId?: string;
  showPosition?: boolean;
  ctaHref?: string;
  ctaLabel?: string;
}) {
  return (
    <div
      data-journey-section-hero={room.id}
      className="grid gap-2 border border-b-0 border-white/20 bg-black/82 px-4 py-3 text-[var(--color-bone)] backdrop-blur-sm sm:grid-cols-[minmax(0,1fr)_minmax(16rem,0.72fr)] sm:items-end sm:gap-6 sm:px-5 sm:py-4"
    >
      <div className="min-w-0">
        <div className="flex items-start justify-between gap-4">
          <span
            className="inline-block origin-left text-[1.35rem] leading-none text-[var(--color-poster)] sm:text-[1.65rem]"
            style={{
              fontFamily: "var(--font-handwritten)",
              transform: "rotate(-3deg)",
            }}
          >
            {room.locator}
          </span>
          {showPosition && (
            <span className="shrink-0 font-[var(--font-header)] text-[0.58rem] font-bold tabular-nums text-white/40">
              {String(room.sceneIndex + 1).padStart(2, "0")} / {String(EXPLORE_ROOMS.length).padStart(2, "0")}
            </span>
          )}
        </div>
        <h2
          id={headingId}
          className="display mt-1 text-[clamp(1.55rem,3vw,2.8rem)] leading-[0.9] text-white"
        >
          {room.headline}
        </h2>
      </div>
      <div>
        <p className="max-w-lg text-[0.68rem] leading-relaxed text-white/60 sm:text-xs">
          {room.description}
        </p>
        {ctaHref && ctaLabel && (
          <Link
            href={ctaHref}
            className="ui-heading mt-2 inline-flex items-center gap-3 border-b border-white/35 pb-1 text-[0.62rem] text-white transition-colors hover:border-[var(--color-poster)] hover:text-[var(--color-poster)] sm:mt-3"
          >
            <span>{ctaLabel}</span>
            <span aria-hidden="true">→</span>
          </Link>
        )}
      </div>
    </div>
  );
}

/** Prioritize the current/next gathering, followed by the latest public recaps. */
function orderedCommunityEvents(events: StudioEvent[]) {
  const priority = { Ongoing: 0, Upcoming: 1, Ended: 2 };
  return [...events].sort((left, right) => {
    const stateOrder = priority[left.status] - priority[right.status];
    const dateOrder = Date.parse(left.dateTime) - Date.parse(right.dateTime);
    return stateOrder || (left.status === "Ended" ? -dateOrder : dateOrder) || left.id.localeCompare(right.id);
  });
}

// Campaign photography can be shown while the Shopify listing is a draft.
// Only the published catalog supplies the purchase link, price and size options.
const DAWSON_ID = "gid://shopify/Product/15596325962049";
const DAWSON_PREVIEW = { price: "$199", shipMonth: "April 2027" };

function dawsonFeature(products: Product[]) {
  const product = products.find((item) => item.shopifyProductGid === DAWSON_ID);
  const available = product?.variants.some((item) => item.available);
  const shipMonth = !product ? DAWSON_PREVIEW.shipMonth
    : product.expectedShipDate ? formatJourneyShipDate(product.expectedShipDate) : undefined;
  const href = product ? getProductColorHref(product) : "#store";
  return { product, available, shipMonth, href };
}

export function JourneyLobbyIndex({ products }: { products: Product[] }) {
  const { product, available, shipMonth, href } = dawsonFeature(products);
  const action = !product ? "View jacket" : !available ? "Sold out" : shipMonth ? "Preorder" : "Shop jacket";
  const content = (
    <>
      <span className="dawson-cover">
        <Image
          src="/media/dawson/front.webp"
          alt="Washed sand canvas with red RUINED lettering and a corduroy collar"
          fill priority sizes="(min-width: 800px) 430px, (min-width: 640px) 50vw, 94vw"
        />
      </span>
      <span className="dawson-caption">
        <span className="dawson-edition">Limited to 100</span>
        <strong className="dawson-name">Dawson Jacket</strong>
        <span className="dawson-meta">
          {product ? <ProductPrice product={product} /> : DAWSON_PREVIEW.price}
          {shipMonth && (!product || available) && <span>Expected to ship in {shipMonth}</span>}
        </span>
        <span className="dawson-action">{action}<span aria-hidden="true">↗</span></span>
      </span>
    </>
  );
  return (
    <div data-journey-lobby-index data-product-handle={product?.id}>
      {product ? (
        <Link className="dawson-feature" href={href}>{content}</Link>
      ) : (
        <a className="dawson-feature" href={href} onClick={(event) => requestWalkRoom(event, href)}>{content}</a>
      )}
    </div>
  );
}

export function JourneyStoreIndex({
  products,
  catalogStatus = products.length ? "ready" : "unavailable",
}: {
  products: Product[];
  catalogStatus?: CatalogStatus;
}) {
  const { product, available, shipMonth, href } = dawsonFeature(products);
  const notice = catalogStatus === "ready" ? null : catalogNotice(catalogStatus);
  return (
    <div data-journey-store-index data-mobile-internal-scroll className="dawson-store">
      <article className="dawson-detail" data-journey-product-card={product?.id} data-product-handle={product?.id}>
        <div className="dawson-photos">
          <Image src="/media/dawson/back.webp" width={920} height={1150} sizes="(min-width: 800px) 225px, 45vw" alt="After the Fear embroidery across the back of the Dawson" />
          <Image src="/media/dawson/sleeve.webp" width={768} height={1152} sizes="(min-width: 800px) 185px, 40vw" alt="Three sleeve patches and embroidered red flowers" />
        </div>
        <div className="dawson-info">
          <div className="dawson-copy">
            <h3 className="dawson-name">
              {product ? <Link href={href}>Dawson Jacket <span aria-hidden="true">↗</span></Link> : "Dawson Jacket"}
            </h3>
            <p className="dawson-meta">
              {product ? <ProductPrice product={product} /> : DAWSON_PREVIEW.price}
              <span>100 pieces · XS–2XL</span>
            </p>
            {product && <StoreSaleNotice product={product} compact className="mt-2 block text-xs" />}
            <p className="dawson-cut">Washed cotton canvas. Corduroy collar. Boxy fit, cut to the belt.</p>
            {(!product || (available && shipMonth)) && (
              <div className="dawson-terms">
                <p>{product ? "Preorder · Pay in full" : "Preorders coming soon"} · <span>Est. shipping in {shipMonth}</span></p>
                <p>If we don’t reach the preorder minimum, you’ll receive a full refund.</p>
                <p>Thank you for supporting our small business.</p>
              </div>
            )}
          </div>
          {product && <JourneyQuickBuy product={product} />}
        </div>
      </article>
      <div className="dawson-browse">
        {notice && <span data-catalog-status={catalogStatus}>{notice.heading}</span>}
        <Link href="/store" aria-label={notice?.retry ? "Try the catalog again" : undefined}>Shop all <span aria-hidden="true">↗</span></Link>
      </div>
    </div>
  );
}

export function JourneyWorkIndex({ projects }: { projects: Project[] }) {
  const featuredProjects = projects.slice(0, 3);
  if (!featuredProjects.length) return null;

  return (
    <div className={JOURNEY_GRID_CLASS}>
      {featuredProjects.map((project, index) => (
        <div
          key={project.no}
          className={JOURNEY_CARD_CLASS}
        >
          {project.image && (
            <Image
              src={project.image}
              alt={project.title}
              fill
              sizes="(min-width: 640px) 22rem, 28vw"
              className="object-cover transition-transform duration-700 group-hover:scale-[1.025]"
            />
          )}
          <span className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/20" />
          <span className="absolute left-2 top-2 font-sans text-[clamp(0.4rem,0.9vw,0.52rem)] font-medium uppercase tracking-[0.14em] text-white/70 sm:left-4 sm:top-4 sm:tracking-[0.2em]">
            {index === 0 ? "Featured · " : ""}
            RU / {project.no}
          </span>
          <span className="absolute bottom-2 left-2 right-2 sm:bottom-4 sm:left-4 sm:right-4">
            <strong className="journey-card-title block text-[clamp(0.62rem,1.8vw,1.125rem)] leading-tight text-white">
              {project.title}
            </strong>
            <span className="mt-1 flex items-center justify-between font-sans text-[clamp(0.4rem,0.9vw,0.52rem)] uppercase tracking-[0.1em] text-white/65 sm:mt-2 sm:tracking-[0.16em]">
              <span>
                {project.medium} · {project.year}
              </span>
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

export function JourneyAboutIndex() {
  const selections = [
    {
      image: "/ruined-hero-lounge.jpg",
      alt: "The lounge at Studio No. 17",
      label: "Studio No. 17",
      title: "What remains, remains.",
      meta: "Practice / Utah / MMXXVI",
    },
    {
      image: "/art/shelf.jpg",
      alt: "Objects and garments from the Ruined studio",
      label: "Objects",
      title: "Objects / Garments",
      meta: "Material / Use / Wear",
    },
    {
      image: "/art/loft.jpg",
      alt: "The Ruined studio loft",
      label: "Spaces",
      title: "Spaces / Direction",
      meta: "Studio / Utah / MMXXVI",
    },
  ];

  return (
    <div className={JOURNEY_GRID_CLASS}>
      {selections.map((selection) => (
        <div key={selection.title} className={JOURNEY_CARD_CLASS}>
          <Image
            src={selection.image}
            alt={selection.alt}
            fill
            sizes="(min-width: 640px) 22rem, 28vw"
            className="object-cover transition-transform duration-700 group-hover:scale-[1.025]"
          />
          <span className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/20" />
          <span className="absolute left-2 top-2 font-sans text-[clamp(0.4rem,0.9vw,0.52rem)] font-medium uppercase tracking-[0.14em] text-white/70 sm:left-4 sm:top-4 sm:tracking-[0.2em]">
            {selection.label}
          </span>
          <span className="absolute bottom-2 left-2 right-2 sm:bottom-4 sm:left-4 sm:right-4">
            <strong className="journey-card-title block text-[clamp(0.62rem,1.8vw,1.125rem)] leading-tight text-white">
              {selection.title}
            </strong>
            <span className="mt-1 flex items-center justify-between font-sans text-[clamp(0.4rem,0.9vw,0.52rem)] uppercase tracking-[0.1em] text-white/65 sm:mt-2 sm:tracking-[0.16em]">
              <span>{selection.meta}</span>
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}

export function JourneyEventsIndex({ events }: { events: StudioEvent[] }) {
  const visibleEvents = orderedCommunityEvents(events).slice(0, 3);
  const nextAvailable = visibleEvents.find((event) => event.status !== "Ended");
  const compactGridClass =
    visibleEvents.length === 1
      ? "min-[1025px]:mx-auto min-[1025px]:w-1/3"
      : visibleEvents.length === 2
        ? "min-[1025px]:mx-auto min-[1025px]:w-2/3"
        : "";
  const columnsClass = visibleEvents.length <= 1 ? "grid-cols-1" : visibleEvents.length === 2 ? "grid-cols-2" : "grid-cols-2 min-[1025px]:grid-cols-3";

  return (
    <div data-journey-events-index>
      <div
        data-journey-event-grid
        className={`grid gap-2 border border-white/25 bg-black/75 p-1 shadow-[7px_8px_0_rgba(0,0,0,0.5)] min-[1025px]:gap-1.5 min-[1025px]:p-1.5 ${columnsClass} ${compactGridClass}`}
      >
        {visibleEvents.map((event, index) => {
          const isEnded = event.status === "Ended";
          const isNextAvailable = event.id === nextAvailable?.id;
          const isDimmed = isEnded;
          const featuredMobile = index === 0 && visibleEvents.length !== 2;
          const mobileCardClass = featuredMobile
            ? `${visibleEvents.length === 3 ? "max-[1025px]:col-span-2 " : ""}max-[1025px]:aspect-[16/9]`
            : "max-[1025px]:aspect-[4/3]";
          const label = isEnded ? "Archive" : event.status === "Ongoing" ? "Happening now"
            : isNextAvailable ? "Next gathering" : "Upcoming";

          return (
            <Link
              key={event.id}
              href={`/community#${event.id}`}
              className={`${JOURNEY_CARD_CLASS} ${mobileCardClass} focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-white`}
              data-journey-event-card={event.id}
              data-event-dimmed={isDimmed ? "true" : undefined}
            >
              {event.image && (
                <Image
                  src={event.image}
                  alt={event.gallery?.[0]?.alt ?? event.title}
                  fill
                  sizes={featuredMobile ? "(min-width: 1025px) 22rem, 90vw" : "(min-width: 1025px) 22rem, 45vw"}
                  className="object-cover transition-transform duration-700 group-hover:scale-[1.025]"
                />
              )}
              <span className="absolute inset-0 bg-gradient-to-t from-black/90 via-transparent to-black/30" />
              {isDimmed && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 bg-black/30 transition-colors duration-300 group-hover:bg-black/20 group-focus-visible:bg-black/20"
                />
              )}
              <span className="absolute left-3 top-3 font-sans text-[0.625rem] font-medium uppercase tracking-[0.12em] text-white/80 min-[1025px]:left-4 min-[1025px]:top-4">
                {label}
              </span>
              <span className="absolute bottom-3 left-3 right-3 min-[1025px]:bottom-4 min-[1025px]:left-4 min-[1025px]:right-4">
                <strong className="journey-card-title block text-base leading-tight text-white min-[1025px]:text-[clamp(0.85rem,1.8vw,1.125rem)]">
                  {event.title}
                </strong>
                <span className="mt-1 flex items-end justify-between gap-2 font-sans text-[0.6875rem] leading-snug text-white/80 min-[1025px]:mt-2">
                  <time dateTime={event.dateOnly ? event.dateTime.slice(0, 10) : event.dateTime}>
                    {event.date}
                    {!isEnded && !event.dateOnly && event.time && event.time !== "Details to come" ? ` · ${event.time}` : ""}
                  </time>
                  <span aria-hidden="true" className="shrink-0 transition-transform group-hover:translate-x-1">
                    ↗
                  </span>
                </span>
              </span>
            </Link>
          );
        })}
      </div>
      <Link
        href="/community"
        className="ui-heading mt-3 flex min-h-11 items-center justify-between border border-white/25 bg-black/80 px-4 py-3 text-xs text-white"
      >
        <span>See all events</span>
        <span aria-hidden="true">→</span>
      </Link>
    </div>
  );
}
