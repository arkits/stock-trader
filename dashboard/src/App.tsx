import { Route, Routes } from "react-router-dom";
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

function App() {
  return (
    <LlmCallProvider>
      <Shell>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/theses" element={<Theses />} />
          <Route path="/theses/:id" element={<ThesisDetail />} />
          <Route path="/runs" element={<Runs />} />
          <Route path="/runs/:id" element={<RunDetail />} />
          <Route path="/log" element={<Log />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Shell>
    </LlmCallProvider>
  );
}

export default App;
