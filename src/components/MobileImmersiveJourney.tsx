"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import MobileWalkTransition, {
  type MobileWalkTransitionHandle,
} from "@/components/sequence/MobileWalkTransition";
import SequenceFrameImage from "@/components/sequence/SequenceFrameImage";
import {
  JourneyEventsIndex,
  JourneyLobbyIndex,
  JourneyStoreIndex,
} from "@/components/sequence/JourneyIndexes";
import JourneyAboutStatement from "@/components/sequence/JourneyAboutStatement";
import JourneyMembersPreview from "@/components/sequence/JourneyMembersPreview";
import { usePublicEvents } from "@/lib/events/use-public-events";
import type { Product } from "@/data/products";
import type { CatalogStatus } from "@/lib/store/catalog";
import { EXPLORE_ROOMS } from "@/data/navigation";
import {
  MOBILE_ARRIVAL_FRAME_PATHS,
  MOBILE_SCENE_IDS,
  mobileSceneIndexFromHash,
  type MobileSceneId,
} from "@/data/mobileJourney";
import { versionSequenceAsset } from "@/data/sequences";
import {
  sequenceAssetFocalX,
  sequenceFocalMediaStyle,
} from "@/utils/sequenceFraming";
import {
  immersiveExperienceMediaQueries,
  isMobileStageExperience,
} from "@/utils/immersiveExperience";

type MobileScene = {
  id: Exclude<MobileSceneId, "events">;
  image: string;
  heading: string;
};

const MOBILE_SCENES = [
  {
    id: "top",
    image: versionSequenceAsset(MOBILE_ARRIVAL_FRAME_PATHS[0]),
    heading: EXPLORE_ROOMS[0].label,
  },
  {
    id: "store",
    image: versionSequenceAsset(MOBILE_ARRIVAL_FRAME_PATHS[1]),
    heading: EXPLORE_ROOMS[1].label,
  },
  {
    id: "about",
    image: versionSequenceAsset(MOBILE_ARRIVAL_FRAME_PATHS[2]),
    heading: EXPLORE_ROOMS[2].label,
  },
  {
    id: "members",
    image: versionSequenceAsset(MOBILE_ARRIVAL_FRAME_PATHS[3]),
    heading: EXPLORE_ROOMS[3].label,
  },
] as const satisfies readonly MobileScene[];

const SWIPE_DISTANCE_PX = 52;
const SWIPE_INTENT_PX = 18;
const MOBILE_FIRESIDE_SRC = versionSequenceAsset(
  "/sequences/fireside/fire-stream-loop-mobile.mp4"
);
const MOBILE_FIRESIDE_POSTER = versionSequenceAsset(
  MOBILE_ARRIVAL_FRAME_PATHS[4]
);
const MOBILE_SCENE_LABELS = EXPLORE_ROOMS.map((room) => room.label);

type GestureStart = {
  pointerId: number;
  x: number;
  y: number;
  swiping: boolean;
};

function MobileRoomScene({
  scene,
  priority,
  active,
  index,
  enhanced,
  selection,
}: {
  scene: MobileScene;
  priority: boolean;
  active: boolean;
  index: number;
  enhanced: boolean;
  selection?: ReactNode;
}) {
  const headingId = `mobile-${scene.id}-heading`;
  const room = EXPLORE_ROOMS[index];

  return (
    <article
      id={scene.id}
      data-scene-id={scene.id}
      aria-labelledby={headingId}
      aria-describedby={`${headingId}-position`}
      aria-roledescription="slide"
      aria-hidden={enhanced && !active ? true : undefined}
      hidden={enhanced && !active}
      className="ruined-mobile-scene"
    >
      <span id={`${headingId}-position`} className="sr-only">
        Slide {index + 1} of {MOBILE_SCENE_IDS.length}
      </span>
      <div className="ruined-mobile-scene__visual">
        <div className="ruined-mobile-scene__media">
          <SequenceFrameImage
            src={scene.image}
            priority={priority}
            className="ruined-mobile-scene__image"
          />
        </div>
        <div className="ruined-mobile-scene__scrim" aria-hidden="true" />
        <div className="ruined-mobile-scene__copy">
          {selection && (
            <div
              className="ruined-mobile-scene__selection"
              role="group"
              aria-label={`${scene.heading} selections`}
            >
              <h2 id={headingId} className="sr-only">{room.headline}</h2>
              {selection}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

function MobileFiresideVideo({
  prepare,
  play,
}: {
  prepare: boolean;
  play: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [visible, setVisible] = useState(false);
  const shouldLoad = prepare && !reduceMotion;
  const shouldPlay = play && shouldLoad;

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncPreference = () => setReduceMotion(media.matches);
    syncPreference();
    media.addEventListener("change", syncPreference);
    return () => media.removeEventListener("change", syncPreference);
  }, []);

  useEffect(() => {
    const videoElement = videoRef.current;
    if (!videoElement) return;
    const video: HTMLVideoElement = videoElement;

    let retryTimer = 0;
    let retryCount = 0;
    let frameCallback: number | null = null;
    let frameFallback = 0;

    const cancelFrameReveal = () => {
      if (
        frameCallback !== null &&
        "cancelVideoFrameCallback" in video
      ) {
        video.cancelVideoFrameCallback(frameCallback);
      }
      frameCallback = null;
      window.cancelAnimationFrame(frameFallback);
      frameFallback = 0;
    };

    const hideVideo = () => {
      cancelFrameReveal();
      setVisible(false);
    };

    const revealDecodedFrame = () => {
      cancelFrameReveal();
      const reveal = () => {
        if (
          shouldPlay &&
          !video.paused &&
          video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
        ) {
          setVisible(true);
        }
      };

      if ("requestVideoFrameCallback" in video) {
        frameCallback = video.requestVideoFrameCallback(() => reveal());
      } else {
        frameFallback = window.requestAnimationFrame(() => {
          frameFallback = window.requestAnimationFrame(reveal);
        });
      }
    };

    function attemptPlayback() {
      if (
        !shouldPlay ||
        document.visibilityState === "hidden" ||
        video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
      ) {
        return;
      }

      video.defaultMuted = true;
      video.muted = true;
      if (!video.paused && !video.ended) {
        revealDecodedFrame();
        return;
      }

      void video.play().catch(() => {
        hideVideo();
        scheduleRetry();
      });
    }

    function scheduleRetry(reload = false) {
      window.clearTimeout(retryTimer);
      if (
        !shouldPlay ||
        document.visibilityState === "hidden" ||
        retryCount >= 4
      ) {
        return;
      }
      const delay = Math.min(1000, 160 * 2 ** retryCount);
      retryCount += 1;
      retryTimer = window.setTimeout(() => {
        if (reload && video.error) video.load();
        attemptPlayback();
      }, delay);
    }

    const handleReady = () => attemptPlayback();
    const handlePlaying = () => {
      retryCount = 0;
      revealDecodedFrame();
    };
    const handleInterrupted = () => {
      hideVideo();
      scheduleRetry();
    };
    const handleError = () => {
      hideVideo();
      scheduleRetry(true);
    };
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") {
        hideVideo();
        return;
      }
      attemptPlayback();
    };

    video.addEventListener("loadeddata", handleReady);
    video.addEventListener("canplay", handleReady);
    video.addEventListener("playing", handlePlaying);
    video.addEventListener("waiting", handleInterrupted);
    video.addEventListener("stalled", handleInterrupted);
    video.addEventListener("pause", handleInterrupted);
    video.addEventListener("error", handleError);
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pageshow", attemptPlayback);
    window.addEventListener("focus", attemptPlayback);

    hideVideo();
    if (!shouldLoad) {
      video.pause();
    } else if (!shouldPlay) {
      video.pause();
      if (video.readyState > HTMLMediaElement.HAVE_NOTHING) {
        video.currentTime = 0;
      } else {
        video.load();
      }
    } else {
      attemptPlayback();
    }

    return () => {
      window.clearTimeout(retryTimer);
      cancelFrameReveal();
      video.removeEventListener("loadeddata", handleReady);
      video.removeEventListener("canplay", handleReady);
      video.removeEventListener("playing", handlePlaying);
      video.removeEventListener("waiting", handleInterrupted);
      video.removeEventListener("stalled", handleInterrupted);
      video.removeEventListener("pause", handleInterrupted);
      video.removeEventListener("error", handleError);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pageshow", attemptPlayback);
      window.removeEventListener("focus", attemptPlayback);
    };
  }, [shouldLoad, shouldPlay]);

  return (
    <video
      ref={videoRef}
      src={shouldLoad ? MOBILE_FIRESIDE_SRC : undefined}
      poster={MOBILE_FIRESIDE_POSTER}
      muted
      loop
      playsInline
      preload={shouldLoad ? "auto" : "none"}
      aria-hidden="true"
      style={sequenceFocalMediaStyle(sequenceAssetFocalX(MOBILE_FIRESIDE_SRC))}
      className={`ruined-mobile-closing__video${
        visible && shouldPlay ? " is-visible" : ""
      }`}
    />
  );
}

export default function MobileImmersiveJourney({
  products,
  catalogStatus,
}: {
  products: Product[];
  catalogStatus?: CatalogStatus;
}) {
  const EVENTS = usePublicEvents();
  const journeyRef = useRef<HTMLElement>(null);
  const walkRef = useRef<MobileWalkTransitionHandle>(null);
  const activeIndexRef = useRef(0);
  const stageEnabledRef = useRef(false);
  const mountedRef = useRef(true);
  const transitioningRef = useRef(false);
  const pendingIndexRef = useRef<number | null>(null);
  const wheelCooldownUntilRef = useRef(0);
  const gestureRef = useRef<GestureStart | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef(0);
  const navigateRef = useRef<(index: number) => void>(() => undefined);
  const [activeIndex, setActiveIndex] = useState(0);
  const [settledIndex, setSettledIndex] = useState(0);
  const [stageEnabled, setStageEnabled] = useState(false);
  const [hasWalked, setHasWalked] = useState(false);
  const [announcement, setAnnouncement] = useState<string>(
    EXPLORE_ROOMS[0].label
  );

  const setScene = useCallback((index: number) => {
    activeIndexRef.current = index;
    setActiveIndex(index);
  }, []);

  const commitScene = useCallback((index: number) => {
    const id = MOBILE_SCENE_IDS[index];
    const hash = `#${id}`;
    if (window.location.hash !== hash) {
      const url = new URL(window.location.href);
      url.hash = hash;
      window.history.replaceState(window.history.state, "", url);
    }
    setSettledIndex(index);
    setAnnouncement(`Now viewing ${MOBILE_SCENE_LABELS[index]}`);
    window.dispatchEvent(
      new CustomEvent("ruined:home-scene-change", {
        detail: { id, hash, index, atLobby: index === 0 },
      })
    );
  }, []);

  const navigateTo = useCallback(
    async (requestedIndex: number) => {
      const targetIndex = Math.max(
        0,
        Math.min(MOBILE_SCENE_IDS.length - 1, requestedIndex)
      );

      if (transitioningRef.current) {
        pendingIndexRef.current = targetIndex;
        return;
      }

      const fromIndex = activeIndexRef.current;
      if (targetIndex === fromIndex) {
        commitScene(targetIndex);
        return;
      }

      setHasWalked(true);
      transitioningRef.current = true;
      const transition = walkRef.current;
      if (transition) {
        await transition.play(fromIndex, targetIndex, () => {
          setScene(targetIndex);
        });
      } else {
        setScene(targetIndex);
      }
      if (!mountedRef.current || !stageEnabledRef.current) {
        transitioningRef.current = false;
        pendingIndexRef.current = null;
        return;
      }
      commitScene(targetIndex);
      transitioningRef.current = false;
      wheelCooldownUntilRef.current = window.performance.now() + 400;

      const pendingIndex = pendingIndexRef.current;
      pendingIndexRef.current = null;
      if (pendingIndex !== null && pendingIndex !== targetIndex) {
        window.setTimeout(() => navigateRef.current(pendingIndex), 0);
      }
    },
    [commitScene, setScene]
  );

  navigateRef.current = (index) => {
    void navigateTo(index);
  };

  useLayoutEffect(() => {
    const initialIndex = mobileSceneIndexFromHash(window.location.hash);
    setScene(initialIndex);
    setSettledIndex(initialIndex);
    setHasWalked(initialIndex !== 0);
    walkRef.current?.prepare(initialIndex);
  }, [setScene]);

  useLayoutEffect(() => {
    const media = immersiveExperienceMediaQueries();
    const syncStage = () => {
      const enabled = isMobileStageExperience();
      stageEnabledRef.current = enabled;
      setStageEnabled(enabled);
      document.documentElement.classList.toggle(
        "ruined-mobile-stage-active",
        enabled
      );
      document.body.classList.toggle("ruined-mobile-stage-active", enabled);
      if (enabled) window.scrollTo({ top: 0, behavior: "auto" });
    };
    syncStage();
    media.forEach((query) => query.addEventListener("change", syncStage));
    return () => {
      stageEnabledRef.current = false;
      media.forEach((query) => query.removeEventListener("change", syncStage));
      document.documentElement.classList.remove("ruined-mobile-stage-active");
      document.body.classList.remove("ruined-mobile-stage-active");
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (stageEnabled) walkRef.current?.prepare(activeIndex);
  }, [activeIndex, stageEnabled]);

  useEffect(() => {
    if (!stageEnabled) return;
    let locationFrame = 0;
    const syncFromLocation = () => {
      cancelAnimationFrame(locationFrame);
      locationFrame = requestAnimationFrame(() => {
        navigateRef.current(mobileSceneIndexFromHash(window.location.hash));
      });
    };
    const requestScene = (event: Event) => {
      const request = event as CustomEvent<{ hash?: string; index?: number }>;
      const requestedIndex =
        typeof request.detail?.index === "number"
          ? request.detail.index
          : mobileSceneIndexFromHash(request.detail?.hash ?? "");
      event.preventDefault();
      navigateRef.current(requestedIndex);
    };

    window.addEventListener("hashchange", syncFromLocation);
    window.addEventListener("popstate", syncFromLocation);
    window.addEventListener("ruined:home-scene-request", requestScene);
    commitScene(activeIndexRef.current);
    return () => {
      cancelAnimationFrame(locationFrame);
      window.removeEventListener("hashchange", syncFromLocation);
      window.removeEventListener("popstate", syncFromLocation);
      window.removeEventListener("ruined:home-scene-request", requestScene);
    };
  }, [commitScene, stageEnabled]);

  const requestOffset = useCallback((offset: -1 | 1) => {
    if (!stageEnabledRef.current) return;
    const nextIndex = activeIndexRef.current + offset;
    if (nextIndex < 0 || nextIndex >= MOBILE_SCENE_IDS.length) return;
    navigateRef.current(nextIndex);
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const target = event.target as Element;
      const internalScroller = target.closest<HTMLElement>(
        "[data-mobile-internal-scroll]"
      );
      if (
        !stageEnabledRef.current ||
        transitioningRef.current ||
        !event.isPrimary ||
        (event.pointerType === "mouse" && event.button !== 0) ||
        target.closest(
          "input, select, textarea, [contenteditable='true']"
        ) ||
        (internalScroller &&
          internalScroller.scrollHeight > internalScroller.clientHeight)
      ) {
        return;
      }
      gestureRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        swiping: false,
      };
    },
    []
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const start = gestureRef.current;
      if (!start || start.pointerId !== event.pointerId) return;
      const verticalDistance = Math.abs(start.y - event.clientY);
      const horizontalDistance = Math.abs(start.x - event.clientX);
      if (
        start.swiping ||
        verticalDistance < SWIPE_INTENT_PX ||
        verticalDistance <= horizontalDistance * 1.2
      ) {
        if (start.swiping) event.preventDefault();
        return;
      }

      start.swiping = true;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Older Safari builds can reject capture during an active touch. The
        // stage still fills the viewport, so the bubbled pointerup remains a
        // valid gesture endpoint.
      }
    },
    []
  );

  const handlePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const start = gestureRef.current;
      gestureRef.current = null;
      if (!start || start.pointerId !== event.pointerId) return;
      const verticalDistance = start.y - event.clientY;
      const horizontalDistance = Math.abs(start.x - event.clientX);
      if (start.swiping) {
        suppressClickRef.current = true;
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 500);
        event.preventDefault();
      }
      if (
        Math.abs(verticalDistance) < SWIPE_DISTANCE_PX ||
        Math.abs(verticalDistance) <= horizontalDistance * 1.2
      ) {
        return;
      }
      requestOffset(verticalDistance > 0 ? 1 : -1);
    },
    [requestOffset]
  );

  const handleClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!suppressClickRef.current) return;
      suppressClickRef.current = false;
      window.clearTimeout(suppressClickTimerRef.current);
      event.preventDefault();
      event.stopPropagation();
    },
    []
  );

  useEffect(
    () => () => window.clearTimeout(suppressClickTimerRef.current),
    []
  );

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLElement>) => {
      if (
        !stageEnabledRef.current ||
        Math.abs(event.deltaY) < 32 ||
        Math.abs(event.deltaY) <= Math.abs(event.deltaX)
      ) {
        return;
      }
      const internalScroller = (event.target as Element).closest<HTMLElement>(
        "[data-mobile-internal-scroll]"
      );
      if (
        internalScroller &&
        internalScroller.scrollHeight > internalScroller.clientHeight
      ) {
        return;
      }
      event.preventDefault();
      if (
        transitioningRef.current ||
        window.performance.now() < wheelCooldownUntilRef.current
      ) {
        return;
      }
      requestOffset(event.deltaY > 0 ? 1 : -1);
    },
    [requestOffset]
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (["ArrowDown", "PageDown"].includes(event.key)) {
        event.preventDefault();
        requestOffset(1);
      } else if (["ArrowUp", "PageUp"].includes(event.key)) {
        event.preventDefault();
        requestOffset(-1);
      } else if (event.key === "Home") {
        event.preventDefault();
        navigateRef.current(0);
      } else if (event.key === "End") {
        event.preventDefault();
        navigateRef.current(MOBILE_SCENE_IDS.length - 1);
      }
    },
    [requestOffset]
  );

  const activeSceneId = MOBILE_SCENE_IDS[activeIndex];
  const roomSelections: readonly ReactNode[] = [
    <JourneyLobbyIndex key="lobby-selections" products={products} />,
    <JourneyStoreIndex key="store-selections" products={products} catalogStatus={catalogStatus} />,
    <JourneyAboutStatement
      key="about-statement"
      headingId="mobile-journey-about-statement-heading"
    />,
    <JourneyMembersPreview
      key="members-preview"
      headingId="mobile-journey-members-heading"
    />,
  ];

  return (
    <section
      ref={journeyRef}
      data-journey="mobile"
      data-mobile-stage={stageEnabled ? "" : undefined}
      data-stage-enabled={stageEnabled ? "" : undefined}
      data-active-scene={activeSceneId}
      aria-labelledby="mobile-journey-heading"
      aria-roledescription="carousel"
      className="ruined-mobile-journey"
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      onPointerCancel={() => {
        gestureRef.current = null;
      }}
      onWheel={handleWheel}
      onClickCapture={handleClickCapture}
      onKeyDown={handleKeyDown}
    >
      <h1 id="mobile-journey-heading" className="sr-only">
        Ruined — objects, garments, spaces, and projects after the fear
      </h1>

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      {stageEnabled && (
        <MobileWalkTransition ref={walkRef} journeyRef={journeyRef} />
      )}

      {stageEnabled && (
        <div className="ruined-mobile-journey__orientation" aria-hidden="true">
          {!hasWalked && activeIndex === 0 && (
            <p className="ruined-mobile-journey__swipe-cue">
              <span>Swipe to walk</span>
              <span className="ruined-mobile-journey__swipe-arrow">&uarr;</span>
            </p>
          )}
          <p className="ruined-mobile-journey__position">
            <span>{String(activeIndex + 1).padStart(2, "0")} / 05</span>
            <span className="ruined-mobile-journey__position-rule">&mdash;</span>
            <span>{MOBILE_SCENE_LABELS[activeIndex]}</span>
          </p>
        </div>
      )}

      {MOBILE_SCENES.map((scene, index) => (
        <MobileRoomScene
          key={scene.id}
          scene={scene}
          priority={index === 0}
          active={activeIndex === index}
          index={index}
          enhanced={stageEnabled}
          selection={roomSelections[index]}
        />
      ))}

      <section
        id="events"
        data-scene-id="events"
        aria-labelledby="mobile-fear-heading"
        aria-describedby="mobile-events-position"
        aria-roledescription="slide"
        aria-hidden={stageEnabled && activeIndex !== 4 ? true : undefined}
        hidden={stageEnabled && activeIndex !== 4}
        className="ruined-mobile-closing"
      >
        <span id="mobile-events-position" className="sr-only">
          Slide 5 of {MOBILE_SCENE_IDS.length}
        </span>
        <div className="ruined-mobile-closing__media" aria-hidden="true">
          <SequenceFrameImage
            src={MOBILE_FIRESIDE_POSTER}
            className="ruined-mobile-scene__image"
          />
          <MobileFiresideVideo
            prepare={stageEnabled && activeIndex >= 3}
            play={
              stageEnabled && activeIndex === 4 && settledIndex === activeIndex
            }
          />
        </div>
        <div
          className="ruined-mobile-closing__inner"
          data-mobile-internal-scroll
        >
          <div
            className="ruined-mobile-closing__selection"
            role="group"
            aria-label={`${EXPLORE_ROOMS[4].label} selections`}
          >
              <h2 id="mobile-fear-heading" className="sr-only">
                {EXPLORE_ROOMS[4].headline}
              </h2>
            <JourneyEventsIndex events={EVENTS} />
          </div>

          <div className="ruined-mobile-closing__footer">
            <div className="ruined-mobile-closing__rule" aria-hidden="true">
              <span>⊕</span>
              <span />
              <span>⊕</span>
            </div>
            <div className="ruined-mobile-closing__credit">
              <span>© 2026 The Ruined Project</span>
              <span>40.4478° N / 111.7783° W</span>
            </div>
          </div>
        </div>
      </section>

      <style>{`
        html.ruined-mobile-stage-active,
        html.ruined-mobile-stage-active body {
          width: 100%;
          height: 100%;
          overflow: hidden !important;
          overscroll-behavior: none;
        }

        html.ruined-mobile-stage-active body > footer {
          display: none;
        }

        .ruined-mobile-journey {
          position: relative;
          display: block;
          overflow: clip;
          isolation: isolate;
          background: #080605;
          color: var(--color-bone, #e5e0d5);
          touch-action: pan-y;
        }

        .ruined-mobile-journey[data-stage-enabled] {
          width: 100%;
          height: 100vh;
          min-height: 100vh;
          overflow: hidden;
          touch-action: pan-x pinch-zoom;
          overscroll-behavior: none;
        }

        .ruined-mobile-journey[data-stage-enabled]:focus-visible {
          outline: 2px solid var(--color-signal, #ffca2c);
          outline-offset: -2px;
        }

        .ruined-mobile-journey[data-stage-enabled][data-active-scene="store"],
        .ruined-mobile-journey[data-stage-enabled][data-active-scene="members"] {
          touch-action: pan-y pinch-zoom;
        }

        .ruined-mobile-scene[data-scene-id="members"] {
          --members-panel-max-height: calc(100dvh - var(--ruined-header-height, 4.5rem) - 9rem - env(safe-area-inset-bottom, 0px));
        }

        .ruined-mobile-journey__orientation {
          position: absolute;
          right: 0;
          bottom: calc(env(safe-area-inset-bottom, 0px) + 0.9rem);
          left: 0;
          z-index: 5;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 0.65rem;
          pointer-events: none;
          transition: opacity 160ms ease-out;
        }

        .ruined-mobile-journey__position,
        .ruined-mobile-journey__swipe-cue {
          margin: 0;
          font-family: var(--font-header, Inter, sans-serif);
          font-weight: var(--weight-header, 700);
          line-height: 1;
          letter-spacing: var(--tracking-body, -0.01em);
          color: var(--color-bone, #e5e0d5);
          text-shadow: 0 1px 10px rgb(0 0 0 / 0.72);
        }

        .ruined-mobile-journey__position {
          display: flex;
          min-height: 2.25rem;
          align-items: center;
          gap: 0.55rem;
          border: 1px solid rgb(229 224 213 / 0.28);
          padding: 0.72rem 0.9rem 0.68rem;
          background: rgb(8 6 5 / 0.78);
          font-size: 0.72rem;
          box-shadow: 3px 3px 0 rgb(0 0 0 / 0.58);
        }

        .ruined-mobile-journey__position-rule {
          color: var(--color-poster, #d0312d);
        }

        .ruined-mobile-journey__swipe-cue {
          display: flex;
          align-items: center;
          gap: 0.45rem;
          font-size: 0.72rem;
          color: rgb(229 224 213 / 0.78);
          animation: ruined-mobile-swipe-cue 1.6s ease-in-out 0.7s infinite;
        }

        .ruined-mobile-journey__swipe-arrow {
          display: inline-block;
          color: var(--color-poster, #d0312d);
          font-size: 1rem;
          line-height: 0.7;
        }

        .ruined-mobile-journey[data-walking] .ruined-mobile-journey__orientation {
          opacity: 0;
        }

        @keyframes ruined-mobile-swipe-cue {
          0%, 100% {
            opacity: 0.5;
            transform: translate3d(0, 3px, 0);
          }
          50% {
            opacity: 1;
            transform: translate3d(0, -3px, 0);
          }
        }

        .ruined-mobile-walk {
          position: absolute;
          inset: 0;
          z-index: 3;
          width: 100%;
          height: 100vh;
          background: #080605;
          opacity: 0;
          pointer-events: none;
          contain: strict;
        }

        .ruined-mobile-scene__media,
        .ruined-mobile-closing__media {
          position: absolute;
          inset: 0;
          z-index: -2;
          background-color: #080605;
          overflow: hidden;
        }

        .ruined-mobile-scene__image {
          user-select: none;
        }

        .ruined-mobile-closing__video {
          z-index: 1;
          opacity: 0;
          transition: opacity 200ms ease-out;
          pointer-events: none;
        }

        .ruined-mobile-closing__video.is-visible {
          opacity: 1;
        }

        .ruined-mobile-journey[data-walking] .ruined-mobile-scene__media,
        .ruined-mobile-journey[data-walking] .ruined-mobile-closing__media,
        .ruined-mobile-journey[data-walking] .ruined-mobile-scene__scrim {
          opacity: 0;
        }

        .ruined-mobile-journey[data-walking] .ruined-mobile-closing {
          background: transparent;
        }

        .ruined-mobile-journey[data-walking] .ruined-mobile-scene__copy,
        .ruined-mobile-journey[data-walking] .ruined-mobile-closing__inner {
          opacity: 0;
          pointer-events: none;
        }

        .ruined-mobile-scene,
        .ruined-mobile-closing {
          position: relative;
          z-index: 1;
          width: 100%;
          height: 100vh;
          min-height: 100vh;
          margin: 0;
        }

        .ruined-mobile-journey[data-stage-enabled] .ruined-mobile-scene,
        .ruined-mobile-journey[data-stage-enabled] .ruined-mobile-closing {
          position: absolute;
          inset: 0;
        }

        .ruined-mobile-scene[hidden],
        .ruined-mobile-closing[hidden] {
          display: none !important;
        }

        .ruined-mobile-scene__visual {
          position: relative;
          height: 100%;
          overflow: hidden;
          isolation: isolate;
        }

        .ruined-mobile-scene__scrim {
          position: absolute;
          inset: 0;
          z-index: -1;
          background:
            linear-gradient(to bottom, rgba(8, 6, 5, 0.24) 0%, transparent 34%),
            linear-gradient(to top, rgba(8, 6, 5, 0.96) 0%, rgba(8, 6, 5, 0.54) 34%, transparent 68%);
          pointer-events: none;
        }

        .ruined-mobile-scene__copy {
          position: absolute;
          inset-inline: 0;
          bottom: 0;
          display: flex;
          flex-direction: column;
          align-items: flex-start;
          padding:
            1.25rem
            max(1.25rem, env(safe-area-inset-right, 0px))
            calc(env(safe-area-inset-bottom, 0px) + 5.75rem)
            max(1.25rem, env(safe-area-inset-left, 0px));
        }

        .ruined-mobile-scene__selection,
        .ruined-mobile-closing__selection {
          width: 100%;
          max-width: min(42rem, 92vh);
          max-width: min(42rem, 92dvh);
          margin-inline: auto;
        }

        .ruined-mobile-scene__selection {
          margin: 0 auto 1rem;
        }

        .ruined-mobile-closing__selection {
          margin-top: 1.75rem;
        }

        .ruined-mobile-scene__link,
        .ruined-mobile-closing__events-link {
          display: inline-flex;
          min-height: 2.75rem;
          align-items: center;
          justify-content: space-between;
          gap: 1.5rem;
          border: 1.5px solid var(--color-bone, #e5e0d5);
          padding: 0.75rem 0.9rem;
          background: color-mix(in srgb, #080605 78%, transparent);
          color: var(--color-bone, #e5e0d5);
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 0.56rem;
          line-height: 1;
          letter-spacing: 0.16em;
          text-decoration: none;
          text-transform: uppercase;
          box-shadow: 4px 4px 0 var(--color-poster, #d0312d);
          -webkit-tap-highlight-color: transparent;
        }

        .ruined-mobile-scene__link:active {
          transform: translate3d(2px, 2px, 0);
          box-shadow: 2px 2px 0 var(--color-poster, #d0312d);
        }

        .ruined-mobile-closing {
          background: linear-gradient(to bottom, rgba(8, 6, 5, 0.72), #080605 58%);
        }

        .ruined-mobile-closing__inner {
          height: 100%;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding:
            max(5rem, env(safe-area-inset-top, 0px))
            max(1.25rem, env(safe-area-inset-right, 0px))
            calc(env(safe-area-inset-bottom, 0px) + 5.75rem)
            max(1.25rem, env(safe-area-inset-left, 0px));
        }

        .ruined-mobile-closing__footer {
          width: 100%;
          margin-top: auto;
          padding-top: 3rem;
        }

        .ruined-mobile-closing__rule {
          display: grid;
          grid-template-columns: auto 1fr auto;
          align-items: center;
          gap: 0.75rem;
          color: color-mix(in srgb, var(--color-bone, #e5e0d5) 42%, transparent);
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 0.6rem;
        }

        .ruined-mobile-closing__rule > span:nth-child(2) {
          height: 1px;
          background: color-mix(in srgb, var(--color-bone, #e5e0d5) 20%, transparent);
        }

        .ruined-mobile-closing__credit {
          display: flex;
          justify-content: space-between;
          gap: 1rem;
          margin-top: 0.75rem;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 0.46rem;
          line-height: 1.5;
          letter-spacing: 0.12em;
          text-transform: uppercase;
          color: color-mix(in srgb, var(--color-bone, #e5e0d5) 48%, transparent);
        }

        .ruined-mobile-closing__credit > span:last-child {
          text-align: right;
        }

        .ruined-mobile-closing__events-link {
          display: flex;
          margin-top: 1.25rem;
          background: rgba(229, 224, 213, 0.04);
        }

        @supports (height: 100svh) {
          .ruined-mobile-journey[data-stage-enabled],
          .ruined-mobile-walk,
          .ruined-mobile-scene,
          .ruined-mobile-closing {
            height: 100svh;
            min-height: 100svh;
          }
        }

        @supports (height: 100dvh) {
          .ruined-mobile-journey[data-stage-enabled],
          .ruined-mobile-walk,
          .ruined-mobile-scene,
          .ruined-mobile-closing {
            height: 100dvh;
            min-height: 100dvh;
          }
        }

        @media (prefers-reduced-motion: reduce) {
          .ruined-mobile-walk {
            display: none;
          }

          .ruined-mobile-closing__video {
            display: none;
          }

          .ruined-mobile-journey__orientation,
          .ruined-mobile-journey__swipe-cue {
            transition: none;
            animation: none;
          }
        }

        @media (max-height: 820px) {
          .ruined-mobile-scene__description {
            display: none;
          }

          .ruined-mobile-scene__selection {
            margin-bottom: 0.7rem;
          }

          .ruined-mobile-closing__selection {
            margin-top: 0.75rem;
          }

          .ruined-mobile-closing__footer {
            padding-top: 1.5rem;
          }
        }

        @media (max-height: 535px) {
          .ruined-mobile-scene[data-scene-id="store"] .ruined-mobile-scene__selection,
          .ruined-mobile-scene[data-scene-id="top"] .ruined-mobile-scene__selection {
            max-width: 40rem;
          }
        }

        @media (max-width: 639px) and (max-height: 480px) {
          .ruined-mobile-scene[data-scene-id="store"] .ruined-mobile-scene__copy {
            padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 3.25rem);
          }
        }

        @media (max-height: 760px) {
          .ruined-mobile-journey[data-stage-enabled][data-active-scene="events"],
          .ruined-mobile-closing__inner {
            touch-action: pan-y pinch-zoom;
          }

          .ruined-mobile-closing__inner {
            justify-content: flex-start;
            overflow-y: auto;
            overscroll-behavior: contain;
          }
        }
      `}</style>
    </section>
  );
}
