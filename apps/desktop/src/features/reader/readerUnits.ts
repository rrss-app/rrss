import type { QueryClient } from "@tanstack/react-query";
import type { WebVerifyStateEvent } from "../../bindings";
import type { ArticleState } from "../../lib/articleState";
import { createReaderDrawer, type ReaderDrawer } from "./readerDrawerUnit";
import type { ReaderOpenOptions } from "./readerNavigation";
import { createReaderSearch, type ReaderSearch } from "./readerSearch";
import { createReaderSession, type ReaderPorts, type ReaderReturnPoint, type ReaderSession } from "./readerSession";

/**
 * 根壳对阅读器的控制入口：打开（文章、网页链接、网页提取）、返回一步与关闭，
 * 以及引用要用的返回点。阅读器的状态经回调传出，不经句柄查询；收录经文章状态传给阅读器。
 */
export type ReaderHostHandle = {
  openArticle: (id: number, opts?: ReaderOpenOptions) => Promise<void>;
  openWebLink: (url: string) => Promise<void>;
  openExtracted: (event: WebVerifyStateEvent) => Promise<void>;
  back: () => boolean;
  close: () => void;
  captureReturn: (ancestor?: ReaderReturnPoint["entry"]) => ReaderReturnPoint | null;
};

export type ReaderUnits = {
  /** 阅读器取数用的查询缓存（来源时间线、相关阅读）。 */
  client: QueryClient;
  session: ReaderSession;
  drawer: ReaderDrawer;
  search: ReaderSearch;
  /** 装配层每次渲染时接上根壳回调与组件一侧的接口。 */
  connect: (ports: ReaderPorts) => void;
  host: () => ReaderPorts;
  /** 当前正文滚动容器（换篇、正文换版时换一个元素）。 */
  bindBody: (body: HTMLDivElement | null) => void;
  body: () => HTMLDivElement | null;
  /** 叠层开合：关闭时把列表定位与踩掉的行交给根壳，在途结果全部作废。 */
  setOpen: (open: boolean) => void;
  mount: () => () => void;
  handle: ReaderHostHandle;
};

/** 一个阅读器的三个单元：阅读会话控制器、篇目抽屉与搜索命中。`articles` 缺省是应用内唯一的文章状态，测试可另建实例注入。 */
export function createReaderUnits(client: QueryClient, articles?: ArticleState): ReaderUnits {
  let ports: ReaderPorts | undefined;
  const host = () => {
    if (!ports) throw new Error("reader units used before connect");
    return ports;
  };
  let body: HTMLDivElement | null = null;
  let opened = false;
  // 三个单元互相只在打开、换页与恢复时通知；先建会话，抽屉与搜索在它之后接上。
  let drawer: ReaderDrawer | undefined;
  let search: ReaderSearch | undefined;
  const session = createReaderSession(host, {
    follow: id => drawer?.follow(id),
    select: id => drawer?.select(id),
    hide: () => drawer?.hide(),
    restoreSource: id => drawer?.restoreSource(id),
    fetchHits: (ticket, id, open) => search?.fetch(ticket, id, open),
    searchFor: (ticket, open) => search!.sessionFor(ticket, open),
  }, client, articles);
  search = createReaderSearch(session);
  drawer = createReaderDrawer(session, search, host, client, () => body);
  const units: ReaderUnits = {
    client,
    session,
    drawer,
    search,
    connect(next) { ports = next; },
    host,
    bindBody(next) { body = next; },
    body: () => body,
    setOpen(open) {
      if (open) {
        opened = true;
        units.drawer.sync();
        return;
      }
      if (opened) {
        opened = false;
        host().onClosed?.({ returnArticleId: session.listReturn(), dismissedIds: units.drawer.dismissedIds() });
      }
      session.reset();
      units.drawer.reset();
    },
    mount() {
      const detach = session.attach();
      const stop = units.drawer.mount();
      return () => {
        stop();
        detach();
        session.dispose();
      };
    },
    handle: {
      openArticle: (id, opts) => session.openArticle(id, opts),
      openWebLink: url => session.openWebLink(url),
      openExtracted: event => session.openExtracted(event),
      back: () => session.back(),
      close: () => session.close(),
      captureReturn: ancestor => session.captureReturn(ancestor),
    },
  };
  return units;
}
