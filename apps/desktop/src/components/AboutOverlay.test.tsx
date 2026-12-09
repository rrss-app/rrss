import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { AboutOverlay } from "./AboutOverlay";
import { createApiStub, type ApiStub } from "../test/api";
import { createReactHarness } from "../test/react";

const box = vi.hoisted(() => ({ api: null as ApiStub | null }));
vi.mock("../lib/api", async () => {
  const { createApiProxy } = await import("../test/api");
  return { api: createApiProxy(() => box.api) };
});

const harness = createReactHarness();
beforeEach(() => { box.api = createApiStub(); });
afterEach(() => { harness.cleanup(); box.api?.assertNoUnexpectedCalls(); });

const click = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

it("describes the app without renderer jargon", () => {
  const { host } = harness.mount(<AboutOverlay onClose={() => {}} />);
  expect(host.textContent).toContain("留在本机");
  expect(host.textContent).not.toContain("Block IR");
  expect(host.textContent).not.toContain("Ammonia");
});

it("shows the embedded license notices and goes back to the about page", async () => {
  box.api!.handle("thirdPartyNotices", () => "example-crate 1.0.0 (MIT)\nPermission is hereby granted…");
  const { host } = harness.mount(<AboutOverlay onClose={() => {}} />);
  click(host.querySelector(".about-notices-link"));
  await harness.flush();
  expect(host.querySelector(".about-notices")?.textContent).toContain("example-crate 1.0.0");

  click(host.querySelector(".about-actions .btn"));
  expect(host.querySelector(".about-notices")).toBeNull();
  expect(host.querySelector(".about-notices-link")).not.toBeNull();
});

it("explains that local builds carry no notices", async () => {
  box.api!.handle("thirdPartyNotices", () => null);
  const { host } = harness.mount(<AboutOverlay onClose={() => {}} />);
  click(host.querySelector(".about-notices-link"));
  await harness.flush();
  expect(host.querySelector(".about-notices")).toBeNull();
  expect(host.querySelector("[role=status]")).not.toBeNull();
});
