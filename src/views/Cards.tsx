// "Show all": every card of a row, loaded a page at a time as the end comes into view.
import { useEffect, useRef, useState } from "react";
import { browseSection, discography, homeSection, relatedArtists } from "../api/spotify";
import { t } from "../i18n";
import type { Card, CardPage } from "../api/types";
import { CardGrid } from "../components/Card";
import type { Route } from "../state/nav";
import { toast } from "../state/toast";
import { useAsync } from "../util/useAsync";
import { Empty, Failed, Loading } from "./common";

type Source = Extract<Route, { page: "cards" }>["source"];

const LOADERS: Record<Source, (uri: string, offset: number) => Promise<CardPage>> = {
  home: homeSection,
  browse: browseSection,
  discography,
  // All of them come in one answer.
  related: (uri, offset) => (offset ? Promise.resolve({ title: "", cards: [], total: 0, next: null }) : relatedArtists(uri)),
};

/** The heading: the row's title, and dimmed after it where the row came from (Home, the genre, the artist). */
function heading(source: Source, page: CardPage, title?: string, from?: string) {
  if (source === "discography") return { title: t("Discography"), from: page.title || from || "" };
  if (source === "related") return { title: t("Fans also like"), from: page.title || from || "" };
  // A Home row says "Home" in the language shown (the route carries the English word).
  if (source === "home") return { title: title || page.title, from: t("Home") };
  return { title: title || page.title, from: from ?? "" };
}

export function CardsView({ source, uri, title, from }: { source: Source; uri: string; title?: string; from?: string }) {
  const load = LOADERS[source];
  const { data, error, loading, retry } = useAsync(() => load(uri, 0), `${source}:${uri}`);
  if (error) return <Failed error={error} onRetry={retry} />;
  if (loading || !data) return <Loading />;
  const head = heading(source, data, title, from);
  return (
    <div className="page cards-page">
      <header className="view-head">
        <h1 className="kit-title view-title">
          {head.title} {head.from && <span className="kit-dim">{head.from}</span>}
        </h1>
      </header>
      <Pages first={data} load={(offset) => load(uri, offset)} />
    </div>
  );
}

function Pages({ first, load }: { first: CardPage; load: (offset: number) => Promise<CardPage> }) {
  const { cards, more, sentinel } = usePaged(first, load);
  return (
    <>
      <CardGrid cards={cards} />
      {cards.length === 0 && <Empty title={t("Nothing here yet")} />}
      {more && (
        <div ref={sentinel} className="more">
          <div className="spinner small" />
        </div>
      )}
    </>
  );
}

/** Cards a page at a time: the next page loads when `sentinel` comes into view. */
export function usePaged(first: CardPage, load: (offset: number) => Promise<CardPage>) {
  const [cards, setCards] = useState<Card[]>(first.cards);
  const [next, setNext] = useState<number | null>(first.next);
  const sentinel = useRef<HTMLDivElement>(null);
  const loadingMore = useRef(false);

  // Next page when the end of the grid comes into view.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || next === null) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0].isIntersecting || loadingMore.current) return;
        loadingMore.current = true;
        load(next)
          .then((page) => {
            setCards((prev) => [...prev, ...page.cards]);
            // A page that adds nothing ends the list, even if Spotify offers another.
            setNext(page.cards.length ? page.next : null);
          })
          .catch((e) => {
            toast(e);
            setNext(null);
          })
          .finally(() => (loadingMore.current = false));
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next]);

  return { cards, more: next !== null, sentinel };
}
