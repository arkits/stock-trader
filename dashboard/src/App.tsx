import { Outlet, type RouteObject } from "react-router-dom";
import { Empty, PageHeader } from "./components/bits";
import { LlmCallProvider } from "./components/LlmCall";
import { Shell } from "./components/Shell";
import { Log } from "./views/Log";
import { Overview } from "./views/Overview";
import { RunDetail } from "./views/RunDetail";
import { Runs } from "./views/Runs";
import { Settings } from "./views/Settings";
import { ThesisDetail } from "./views/ThesisDetail";
import { Theses } from "./views/Theses";

function NotFound() {
  return (
    <>
      <PageHeader title="No such page" />
      <Empty>Nothing lives at this address.</Empty>
    </>
  );
}

/** The shell around every screen; the router renders the current one into the outlet. */
function App() {
  return (
    <LlmCallProvider>
      <Shell>
        <Outlet />
      </Shell>
    </LlmCallProvider>
  );
}

/*
 * Every screen is a route of the data router itself, not of a nested <Routes>: only data routes
 * navigate through the router, and only those navigations can run as view transitions.
 */
export const routes: RouteObject[] = [
  {
    element: <App />,
    children: [
      { path: "/", element: <Overview /> },
      { path: "/theses", element: <Theses /> },
      { path: "/theses/:id", element: <ThesisDetail /> },
      { path: "/runs", element: <Runs /> },
      { path: "/runs/:id", element: <RunDetail /> },
      { path: "/log", element: <Log /> },
      { path: "/settings", element: <Settings /> },
      { path: "*", element: <NotFound /> },
    ],
  },
];
