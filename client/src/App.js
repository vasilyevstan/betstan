import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { Route, Routes, useLocation } from 'react-router-dom';
import EventList from './pages/event/EventList';
import Header from './Header';
import AuthPage from './pages/auth/AuthPage';
import LogOut from './pages/auth/LogOut';
import ForgotPassword from './pages/auth/ForgotPassword';
import Backoffice from './pages/account/Backoffice';
import RiskCentre from './pages/account/RiskCentre';
import MyBets from './pages/account/MyBets';
import Profile from './pages/account/Profile';
import Slip from './pages/Slip';
import Statistics from './pages/account/Statistics';
import Telemetry from './pages/Telemetry';
import getRouteIdentity from './routeIdentity';
import { BET_KIND } from './liveBettingUtils';
import BackofficeMarkets, { BackofficeMarketDesigner } from './pages/account/BackofficeMarkets';
import useMaintenanceNotice from './hook/useMaintenanceNotice';
import './styles/markets.css';

const allowedVariants = new Set(['v1', 'v2', 'v3']);
const allowedThemes = new Set(['dark', 'light']);

const getParam = (search, key, fallback, allowedValues) => {
  const value = new URLSearchParams(search).get(key);
  return allowedValues.has(value) ? value : fallback;
};

const getUiVariant = (search) => getParam(search, 'ui', 'v1', allowedVariants);
const getTheme = (search) => getParam(search, 'theme', 'dark', allowedThemes);

const App = () => {
  const location = useLocation();
  const lastReportedPath = useRef(null);
  const lastReportedSpecificPage = useRef(null);
  const authRequestSequence = useRef(0);
  const mainContent = useRef(null);
  const routeIdentity = getRouteIdentity(location.pathname);
  const telemetryPath = location.pathname.toLowerCase().replace(/\/+$/, '') || '/';
  const specificPage = telemetryPath === '/backoffice/markets'
    ? 'market-template' : telemetryPath === '/backoffice/risk-centre' ? 'risk-centre' : null;
  const uiVariant = useMemo(() => getUiVariant(location.search), [location.search]);
  const theme = useMemo(() => getTheme(location.search), [location.search]);
  const isTelemetryRoute = routeIdentity === '/telemetry';

  const maintenance = useMaintenanceNotice();
  const [currentUser, setCurrentUser] = useState();
  const [isCurrentUserResolved, setIsCurrentUserResolved] = useState(false);
  // A failed lookup still resolves (so account pages carry on as signed out), but it does not
  // prove a guest: the slip must not load a guest's boards on its strength.
  const [isCurrentUserLookupFailed, setIsCurrentUserLookupFailed] = useState(false);
  const [selectedSelectionKeys, setSelectedSelectionKeys] = useState(new Set());
  const [slipRefreshSignal, setSlipRefreshSignal] = useState(0);
  // The kind of the pick just placed; the nonce lets the same kind twice in a row re-activate its tab.
  const [slipTabRequest, setSlipTabRequest] = useState(null);
  const [statsRefreshToken, setStatsRefreshToken] = useState(0);
  const [backofficeRefreshToken, setBackofficeRefreshToken] = useState(0);
  const visibleOfflineEventIds = useMemo(() => {
    if (currentUser?.role !== 'ADMIN') {
      return new Set();
    }

    const rawIds = new URLSearchParams(location.search)
      .get('acceptanceEventIds')
      ?.split(',')
      .slice(0, 10) ?? [];
    return new Set(rawIds.filter((eventId) => /^[a-f0-9]{24}$/.test(eventId)));
  }, [currentUser, location.search]);

  const fetchData = useCallback(async () => {
    const requestSequence = ++authRequestSequence.current;
    setIsCurrentUserResolved(false);
    setIsCurrentUserLookupFailed(false);
    try {
      const response = await axios.get('/api/auth/currentuser');
      if (requestSequence !== authRequestSequence.current) return undefined;
      setCurrentUser(response.data.currentUser);
      return response.data.currentUser;
    } catch {
      if (requestSequence === authRequestSequence.current) {
        setCurrentUser();
        setIsCurrentUserLookupFailed(true);
      }
    } finally {
      if (requestSequence === authRequestSequence.current) setIsCurrentUserResolved(true);
    }
  }, []);

  // Auth refreshes call this with no kind, so they reload the slip without changing its tab.
  const requestSlipRefresh = useCallback((betKind, selectionKey) => {
    setSlipRefreshSignal((currentSignal) => currentSignal + 1);
    if (betKind === BET_KIND.LIVE || betKind === BET_KIND.PRE_MATCH) {
      setSlipTabRequest((currentRequest) => ({ betKind, selectionKey, nonce: (currentRequest?.nonce ?? 0) + 1 }));
    }
  }, []);

  const refreshStats = useCallback(() => {
    setStatsRefreshToken((currentToken) => currentToken + 1);
  }, []);

  const refreshBackoffice = useCallback(() => {
    setBackofficeRefreshToken((currentToken) => currentToken + 1);
  }, []);

  const handleAuthChange = useCallback(() => {
    fetchData();
    requestSlipRefresh();
  }, [fetchData, requestSlipRefresh]);

  const handleProfileSaved = useCallback((ownerId, displayName) => {
    setCurrentUser((user) => user?.id === ownerId ? { ...user, displayName } : user);
  }, []);

  const focusMainContent = useCallback((event) => {
    event.preventDefault();
    mainContent.current?.focus({ preventScroll: true });
    mainContent.current?.scrollIntoView?.({ block: 'start' });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-bs-theme', theme);
  }, [theme]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (lastReportedPath.current === routeIdentity) {
      return;
    }
    lastReportedPath.current = routeIdentity;

    const page = routeIdentity === '/'
      ? 'main'
      : routeIdentity === '/backoffice'
        ? 'admin'
        : null;
    if (page) {
      axios.post('/api/telemetry/page-view', { page }).catch(() => undefined);
    }
  }, [routeIdentity]);

  useEffect(() => {
    if (lastReportedSpecificPage.current === specificPage) return;
    lastReportedSpecificPage.current = specificPage;
    if (specificPage) {
      axios.post('/api/telemetry/page-view', { page: specificPage }).catch(() => undefined);
    }
  }, [specificPage]);

  return <div className={`app-shell ui-variant-${uiVariant} ui-theme-${theme}`}>
    <a className="skip-link" href="#main-content" onClick={focusMainContent}>
      Skip to main content
    </a>
    <Header currentUser={currentUser} uiVariant={uiVariant} theme={theme} />

    <div className={`container-fluid app-shell__content app-shell__content--${uiVariant}`}>
      {maintenance && <p className="alert alert-warning app-maintenance-notice" role="status">
        <strong>Scheduled maintenance:</strong> betting is temporarily paused.
      </p>}
      <div className={`app-desk${isTelemetryRoute ? ' app-desk--full' : ''}`}>
        <div className="app-desk__main">
          <main
            className="app-shell__main"
            id="main-content"
            ref={mainContent}
            tabIndex="-1"
          >
            <Routes>
              <Route
                path="/"
                element={<EventList
                  onSelectionPlaced={requestSlipRefresh}
                  selectedSelectionKeys={selectedSelectionKeys}
                  uiVariant={uiVariant}
                  visibleOfflineEventIds={visibleOfflineEventIds}
                  onScopedAccessFailure={fetchData}
                  isScopedAccessResolved={isCurrentUserResolved}
                />}
              />
              <Route path="/signup" element={<AuthPage tab="signup" callback={handleAuthChange} />} />
              <Route path="/backoffice/markets" element={<BackofficeMarketDesigner />} />
              <Route path="/backoffice/risk-centre" element={<RiskCentre />} />
              <Route path="/backoffice/events/analysis" element={<RiskCentre key="open-event-analysis" eventAnalysis />} />
              <Route path="/backoffice/events/:eventId/analysis" element={<RiskCentre key="selected-event-analysis" eventAnalysis />} />
              <Route path="/backoffice/events/:eventId/markets" element={<BackofficeMarkets />} />
              <Route path="/logout" element={<LogOut callback={handleAuthChange} />} />
              <Route path="/login" element={<AuthPage tab="login" callback={handleAuthChange} />} />
              <Route path="/forgot-password" element={<ForgotPassword />} />
              <Route
                path="/backoffice"
                element={<Backoffice
                  onChanged={refreshBackoffice}
                  refreshToken={backofficeRefreshToken}
                />}
              />
              <Route path="/bets" element={<MyBets currentUser={currentUser}
                isCurrentUserResolved={isCurrentUserResolved} onAuthRefresh={fetchData} />} />
              <Route path="/profile" element={<Profile currentUser={currentUser}
                isCurrentUserResolved={isCurrentUserResolved} onAuthRefresh={fetchData}
                onProfileSaved={handleProfileSaved} />} />
              <Route path="/telemetry" element={<Telemetry />} />
              <Route
                path="*"
                element={<EventList
                  onSelectionPlaced={requestSlipRefresh}
                  selectedSelectionKeys={selectedSelectionKeys}
                  uiVariant={uiVariant}
                  visibleOfflineEventIds={visibleOfflineEventIds}
                  onScopedAccessFailure={fetchData}
                  isScopedAccessResolved={isCurrentUserResolved}
                />}
              />
            </Routes>
          </main>
        </div>
        {!isTelemetryRoute ? (
          <aside className="app-desk__statistics" aria-labelledby="statistics-region-heading">
            <section className="section-panel app-shell__sidebar">
              <h2 className="app-sidebar__title" id="statistics-region-heading">Statistics</h2>
              <Statistics refreshToken={statsRefreshToken} uiVariant={uiVariant} />
            </section>
          </aside>
        ) : null}
        {!isTelemetryRoute ? (
          <aside className="app-desk__slips" aria-labelledby="slips-region-heading">
            <section className="section-panel app-shell__sidebar">
              <h2 className="app-sidebar__title" id="slips-region-heading">Slip</h2>
              <Slip
                currentUser={currentUser}
                isCurrentUserLookupFailed={isCurrentUserLookupFailed}
                isCurrentUserResolved={isCurrentUserResolved}
                onBoardSubmitted={refreshStats}
                onSelectionKeysChange={setSelectedSelectionKeys}
                refreshSignal={slipRefreshSignal}
                tabRequest={slipTabRequest}
                uiVariant={uiVariant}
              />
            </section>
          </aside>
        ) : null}
      </div>
    </div>
  </div>;
};

export default App;
