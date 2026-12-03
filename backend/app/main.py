import asyncio
import html
import json
import logging
import re
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from fastapi import FastAPI, Depends, HTTPException, Request, UploadFile, File, Form
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.gzip import GZipMiddleware
from sqlalchemy.orm import Session
from sqlalchemy import func
from .config import settings
from .database import Base, engine, get_db, SessionLocal
from .placement import Placement, safe as _safe_name
from .models import Lab, PatientCase, EmbryoSample, PGTTest, KVStore, CaseImage, ProtocolDocument, ActivityLog, TrfSubmission, SampleTrf, CaseRunAssignment, User, Followup, EmbryoOutcome, OutcomeHistory, SampleRemark
from .schemas import LabCreate, CaseCreate, SampleCreate, TestCreate, KVValue, CellEditIn, NewSampleIn
from .sheet_sync import parse_sources, sync_sources
from . import result_columns
from . import auth, batches, cell_edits, edits_sheet, mailer, new_samples, storage, trf_fill, trf_pdf, userstore
from . import integration_client
from . import pgta_report
from .clients import resolve_client, directory as client_directory
from sqlalchemy import inspect, text
import mimetypes

Base.metadata.create_all(bind=engine)

from .migrations import run as _run_migrations
_run_migrations()
# Logins live in two separate databases (clients -> PostgreSQL, team -> MySQL); create their tables.
userstore.init()

def _seed_activity_from_upload_log():
    db = SessionLocal()
    try:
        if db.query(ActivityLog.id).first():
            return
        row = db.get(KVStore, "embryomatrix-upload-log")
        for e in (row.value if row and isinstance(row.value, list) else []):
            try:
                at = datetime.fromisoformat(str(e.get("at", "")).replace("Z", "+00:00")).astimezone(timezone.utc).replace(tzinfo=None)
            except ValueError:
                at = datetime.utcnow()
            db.add(ActivityLog(at=at, username=e.get("by") or "", role=e.get("role") or "", action="result_upload",
                               detail=f"{', '.join(e.get('files', []))} · {e.get('matched', 0)} sample(s) matched"))
        db.commit()
    finally:
        db.close()

_seed_activity_from_upload_log()
app = FastAPI(title=settings.app_name)
# The case store is ~11 MB of JSON; compressing it cuts page-load time sharply over the tunnel.
app.add_middleware(GZipMiddleware, minimum_size=1024)
STATIC = Path(__file__).parent.parent.parent / "frontend"
ASSETS = Path(__file__).parent.parent.parent / "assets"
UPLOADS = settings.uploads_dir
UPLOADS.mkdir(parents=True, exist_ok=True)
app.mount("/static/assets", StaticFiles(directory=ASSETS), name="assets")
app.mount("/static", StaticFiles(directory=STATIC), name="static")
app.include_router(pgta_report.router)

@app.get("/uploads/{path:path}")
def serve_upload(path: str):
    """Files under uploads/ may be gzip-compressed at rest (storage.py) - this
    decompresses transparently, so every consumer (browser UI, the lab-PC sync
    script, an export download) gets plain original bytes over a normal GET,
    with no client-side unzip step required. Old, pre-compression files (no
    .gz) are served as-is."""
    full = (UPLOADS / path).resolve()
    if UPLOADS.resolve() not in full.parents or not full.is_file():
        raise HTTPException(404, "Not found")
    data = storage.read_decompressed(full)
    guess_name = path[:-3] if path.endswith(".gz") else path
    content_type = mimetypes.guess_type(guess_name)[0] or "application/octet-stream"
    return Response(content=data, media_type=content_type,
                    headers={"Content-Disposition": f'inline; filename="{Path(guess_name).name}"'})

# No login of its own: this app is embedded behind another gated application,
# which authenticates the user and forwards their identity on every request via
# the X-Auth-User / X-Auth-Role headers. Those headers must be set (and any
# client-supplied copies stripped) by the trusted proxy in front of this
# service — this app does not verify them itself, so it must never be reachable
# except through that proxy.
# role -> unix time of that role's most recent identified request. In-memory
# only: resets when the server restarts.
_last_seen: dict[str, float] = {}
_login_fails: dict[str, list[float]] = {}
ACTIVE_WINDOW_SECONDS = 5 * 60

def log_activity(db: Session, action: str, detail: str = "", user: dict | None = None, request: Request | None = None):
    if user is None and request is not None:
        user = getattr(request.state, "user", None)
    user = user or {}
    db.add(ActivityLog(username=user.get("username") or "", role=user.get("role") or "", action=action, detail=detail))
    db.commit()

FULL_ACCESS_ROLES = {"admin", "senior_executive", "team_lead"}
# Only these may edit an embryo's result/sheet cells and manage logins. Team leads see and upload
# everything but cannot change results.
RESULT_EDIT_ROLES = {"admin", "senior_executive", "team_lead"}
# Who may approve uploaded results for release to clients.
RESULT_APPROVE_ROLES = {"admin", "senior_executive"}
USER_ADMIN_ROLES = {"admin", "senior_executive"}
ALL_ROLES = ["admin", "senior_executive", "team_lead", "member", "coordinator", "reporting_person", "client", "embryologist"]
# The report released date column (NGS report date). The reporting_person role may edit ONLY this
# column via /api/cell-edits; result editors may edit it and the other EDITABLE_COLUMNS.
REPORT_DATE_COLUMN = "ngs report"
REPORT_DATE_ROLES = {"reporting_person"}
# Role -> (method, path regex) pairs it may call. admin and team_lead may call everything;
# a role not listed here can only sign in/out and ask who it is.
_ROLE_RULES = {
    "member": [
        ("GET", r"/api/(store/.+|cases|cases/[^/]+/images|images|case-runs|dashboard|cell-edits|edits-sheet|result-file-months|sync-sheet/status|sample-remarks)"),
        ("GET", r"/uploads/.+"), ("POST", r"/api/sync-sheet"), ("POST", r"/api/cases/[^/]+/images"),
        ("GET", r"/api/batches(/[^/]+/xlsx)?"), ("POST", r"/api/batches(/results)?"), ("DELETE", r"/api/batches/[^/]+"),
        # Files the clinic signs on paper arrive at the lab as a hard copy, so staff file the
        # scan here. Read and attach only - approving, editing and deleting stay with the leads.
        ("GET", r"/api/trf"), ("GET", r"/api/trf/\d+"), ("GET", r"/api/trf/\d+/pdf"),
        ("POST", r"/api/trf/\d+/signed"), ("GET", r"/api/trf/\d+/signed"),
        # Noting why an overdue sample is late is an everyday task for anyone working the list.
        ("PATCH", r"/api/sample-remarks/[^/]+"),
    ],
    # Coordinator: read-only home page (same data the member role can read).
    "coordinator": [
        ("GET", r"/api/(store/.+|cases|cases/[^/]+/images|images|case-runs|dashboard|cell-edits|edits-sheet|result-file-months|sync-sheet/status|sample-remarks)"),
        ("GET", r"/uploads/.+"), ("POST", r"/api/sync-sheet"),
    ],
    # Reporting person: Run status tabs + Report preparation (pgta tool). May set the report
    # released date via cell-edits (the endpoint column-gates it to "ngs report"); read-only elsewhere.
    "reporting_person": [
        ("GET", r"/api/(store/.+|cases|cases/[^/]+/images|images|case-runs|dashboard|cell-edits|edits-sheet|result-files|result-file-months|sync-sheet/status|sample-remarks)"),
        ("GET", r"/uploads/.+"), ("POST", r"/api/sync-sheet"),
        ("POST", r"/api/cell-edits"), ("DELETE", r"/api/cell-edits"),
        ("GET", r"/api/pgta/.+"), ("POST", r"/api/pgta/.+"),
        ("PATCH", r"/api/sample-remarks/[^/]+"),
    ],
    # External roles: client (center login) and embryologist (cross-client person login).
    # Both get the same route access — the difference is in what DATA they see (filtered server-side).
    "client": [
        ("GET",  r"/api/store/.+"),
        ("POST", r"/api/(trf|trf-image|trf/preview-pdf)"), ("GET", r"/api/trf-image/[^/]+"),
        ("GET",  r"/api/followups"), ("POST", r"/api/followups/save"), ("GET", r"/api/my-embryos"),
        ("GET",  r"/api/my-trfs"), ("GET", r"/api/trf/\d+/signed"),
        ("POST", r"/api/new-samples(/trf)?"),
        ("GET",  r"/api/cases/[^/]+/images"), ("GET", r"/uploads/.+"),
    ],
    "embryologist": [
        ("GET",  r"/api/store/.+"),
        ("POST", r"/api/(trf|trf-image|trf/preview-pdf)"), ("GET", r"/api/trf-image/[^/]+"),
        ("GET",  r"/api/followups"), ("POST", r"/api/followups/save"), ("GET", r"/api/my-embryos"),
        ("GET",  r"/api/my-trfs"), ("GET", r"/api/trf/\d+/signed"),
        ("POST", r"/api/new-samples(/trf)?"),
        ("GET",  r"/api/cases/[^/]+/images"), ("GET", r"/uploads/.+"),
    ],
}
# Logging in must always be reachable, whatever role a STALE cookie in the browser belongs to.
# The role-check in the middleware below re-reads a cookie's role on every request, including
# the POST to /api/login itself - so a left-over session from an earlier member/coordinator/
# embryologist login (none of which list /api/login in their own rules) blocked every later
# login attempt in that browser with "Your role does not have access to this", before the new
# credentials were ever checked. Confirmed 2026-10-24: a senior_executive account (full access
# once actually signed in) couldn't sign in at all because of someone else's stale cookie.
_ALWAYS_OK = {("GET", "/api/whoami"), ("POST", "/api/logout"), ("POST", "/api/login")}

def role_allows(role: str, method: str, path: str) -> bool:
    if (method, path) in _ALWAYS_OK:
        return True
    if role in FULL_ACCESS_ROLES:
        return role in RESULT_EDIT_ROLES or not (method in ("POST", "DELETE") and path == "/api/cell-edits")
    return any(m == method and re.fullmatch(rx, path) for m, rx in _ROLE_RULES.get(role, []))

@app.middleware("http")
async def identify_user(request: Request, call_next):
    path = request.url.path
    sync_key = request.headers.get("x-image-sync-key", "")
    # Same key covers every "pull files down to the lab PC" endpoint, not just images —
    # it only ever grants read/list access, never write, so widening its scope is safe.
    SYNC_PATHS = {"/api/images", "/api/protocols", "/api/result-files", "/api/trf-files", "/api/sample-trf-files", "/api/case-runs"}
    if sync_key and (path in SYNC_PATHS or path.startswith("/uploads/")) and request.method == "GET":
        if settings.image_sync_token and secrets.compare_digest(sync_key.encode(), settings.image_sync_token.encode()):
            request.state.user = {"username": "File sync", "role": "sync"}
            return await call_next(request)
        return JSONResponse({"detail": "Invalid sync key"}, status_code=401)
    if settings.builtin_login:
        # Own login: identity comes only from the signed session cookie; the X-Auth headers are ignored.
        sess = auth.read_token(request.cookies.get(auth.COOKIE, ""))
        if sess:  # re-resolve on every request (by the username+email pair) so a role change or removal applies at once
            v = userstore.find_by_credentials(sess["username"], sess.get("email", ""))
            if v:
                sess = {"username": v.username, "role": v.role, "email": v.email or ""}
            elif sess.get("role") in (userstore.CLIENT_ROLE, userstore.EMBRYOLOGIST_ROLE) and integration_client.configured():
                # API-only external login (client or embryologist): not in any local store, so we
                # can't re-resolve it here. The session token is signed and time-limited — trust it.
                pass
            else:
                sess = None
        request.state.user = sess or {}
        # /uploads/ holds patient files. Lab-PC sync still pulls them anonymously over the LAN,
        # but a request relayed by a tunnel/reverse proxy (these headers) must sign in, so
        # publishing the app can't hand result files and TRFs to anyone holding a URL.
        proxied = "x-forwarded-for" in request.headers or "cf-connecting-ip" in request.headers
        if not sess and path not in ("/login", "/api/login", "/otp", "/api/login/verify", "/api/login/resend", "/api/health") and not path.startswith("/static/login"):
            if path.startswith("/api/") or (proxied and path.startswith("/uploads/")):
                return JSONResponse({"detail": "Sign in required"}, status_code=401)
            if path == "/":
                return RedirectResponse("/login")
        if sess and path.startswith(("/api/", "/uploads/")) and not role_allows(sess["role"], request.method, path):
            return JSONResponse({"detail": "Your role does not have access to this"}, status_code=403)
        username, role = (sess or {}).get("username", ""), (sess or {}).get("role", "")
    else:
        username = request.headers.get("x-auth-user", "")
        role = request.headers.get("x-auth-role", "")
        request.state.user = {"username": username, "role": role} if username else {}
    if username:
        _last_seen[role or ""] = time.time()
    response = await call_next(request)
    # Make browsers revalidate the page shell so UI updates show without a hard refresh.
    if path == "/" or path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response

@app.get("/sw.js")
def service_worker():
    """Served from the site root so the installed app's scope covers every page."""
    return FileResponse(STATIC / "sw.js", media_type="application/javascript", headers={"Cache-Control": "no-cache"})

@app.get("/login")
def login_page():
    return FileResponse(STATIC / "login.html")

@app.get("/m")
@app.get("/m/{path:path}")
def mobile_app(path: str = ""):
    """The phone app (slim mobile UI). Its own SPA under frontend/m/, served here and
    wrapped by Capacitor for the app stores. All deep links fall back to its shell."""
    return FileResponse(STATIC / "m" / "index.html")

def _mask_email(addr: str) -> str:
    """j***@andersondiagnostics.in - enough to recognise the inbox, not enough to reveal it."""
    addr = (addr or "").strip()
    if "@" not in addr:
        return addr
    local, _, domain = addr.partition("@")
    shown = (local[0] + "***") if local else "***"
    return f"{shown}@{domain}"

def _send_login_code(email: str, code: str) -> bool:
    """Email the 6-digit sign-in code. Returns True if actually sent. With SMTP not yet
    configured nothing goes out (the caller then falls back to showing the code for testing)."""
    if not mailer.configured():
        return False
    text = (f"Your EmbryoMatrix sign-in code is {code}\n\n"
            f"Enter it on the verification screen to finish signing in. "
            f"The code expires in {auth.OTP_SECONDS // 60} minutes.\n\n"
            f"If you did not try to sign in, you can ignore this email.")
    html = (f"<p>Your EmbryoMatrix sign-in code is:</p>"
            f"<p style='font-size:26px;font-weight:700;letter-spacing:4px;margin:8px 0'>{code}</p>"
            f"<p>Enter it on the verification screen to finish signing in. "
            f"The code expires in {auth.OTP_SECONDS // 60} minutes.</p>"
            f"<p style='color:#6b7f7d;font-size:13px'>If you did not try to sign in, you can ignore this email.</p>")
    try:
        mailer.send([email], "Your EmbryoMatrix sign-in code", text, html)
        return True
    except Exception:
        logging.getLogger(__name__).exception("Failed to email the sign-in code")
        return False

@app.post("/api/login")
async def login(request: Request, db: Session = Depends(get_db)):
    ip = (request.client.host if request.client else "")
    now = time.time()
    recent = [t for t in _login_fails.get(ip, []) if now - t < 600]
    if len(recent) >= 10:
        raise HTTPException(429, "Too many attempts - try again in a few minutes")
    body = await request.json()
    # Login identity is username + email + password. A mailbox can be shared (one team address, or
    # one client centre's address), so email alone is not unique - the username tells people apart.
    username = str(body.get("username", "")).strip()
    email = str(body.get("email", "")).strip()
    password = str(body.get("password", ""))
    u = userstore.find_by_credentials(username, email)  # finds staff (team store), and any local client
    staff = u is not None and not u.is_client
    # CLIENT login via IT (gated). Clients are API-only: they may NOT exist in our local stores, so we
    # don't require a local row. Staff always use the local path below; everyone else, when the
    # integration is on, authenticates through IT (which validates the password and sends the OTP).
    if integration_client.configured() and not staff:
        try:
            ok, it_hash, msg = integration_client.client_login_start(username, email, password)
        except integration_client.IntegrationError:
            raise HTTPException(502, "The sign-in service is temporarily unavailable. Please try again.")
        if not ok:
            _login_fails[ip] = recent + [now]
            raise HTTPException(401, "Wrong username, email or password")
        if not it_hash:
            raise HTTPException(502, "Could not start verification. Please try again.")
        # Use the user's actual role if found locally (client vs embryologist); default to client.
        it_role = u.role if (u and u.is_client) else userstore.CLIENT_ROLE
        key = auth.start_pending_external(username, it_role, email, it_hash)
        resp = JSONResponse({"ok": True, "otp": True, "sentTo": _mask_email(email)})
        resp.set_cookie(auth.PENDING, key, max_age=auth.OTP_SECONDS, httponly=True, samesite="lax")
        return resp
    # LOCAL path (staff always; clients only when the integration is off). Verify the password here.
    if not u:
        _login_fails[ip] = recent + [now]
        raise HTTPException(401, "Wrong username, email or password")
    if not auth.verify_password(password, u.password_hash):
        _login_fails[ip] = recent + [now]
        raise HTTPException(401, "Wrong username, email or password")
    # Second factor is for CLIENTS only, and only when they have an email to send the code to.
    # Staff (every other role) sign in with email + password alone.
    if u.is_client and (u.email or "").strip():
        key, code = auth.start_pending(u.username, u.role, u.email)
        sent = _send_login_code(u.email, code)
        out = {"ok": True, "otp": True, "sentTo": _mask_email(u.email)}
        if not sent:
            out["devCode"] = code  # SMTP not configured yet: surface the code so the flow is testable
        resp = JSONResponse(out)
        resp.set_cookie(auth.PENDING, key, max_age=auth.OTP_SECONDS, httponly=True, samesite="lax")
        return resp
    log_activity(db, "login", "", user={"username": u.username, "role": u.role})
    resp = JSONResponse({"ok": True, "otp": False})
    resp.set_cookie(auth.COOKIE, auth.make_token(u.username, u.role, u.email or ""), max_age=auth.SESSION_SECONDS, httponly=True, samesite="lax")
    return resp

@app.post("/api/login/verify")
async def login_verify(request: Request, db: Session = Depends(get_db)):
    ip = (request.client.host if request.client else "")
    now = time.time()
    recent = [t for t in _login_fails.get(ip, []) if now - t < 600]
    if len(recent) >= 10:
        raise HTTPException(429, "Too many attempts - try again in a few minutes")
    key = request.cookies.get(auth.PENDING, "")
    if not auth.peek_pending(key):
        raise HTTPException(400, "Your code has expired - please sign in again")
    body = await request.json()
    code = str(body.get("code", ""))
    ext = auth.pending_external(key)
    if ext:
        # IT-driven 2FA: IT verifies the OTP against the hash we stored at login.
        try:
            verified = integration_client.client_otp_verify(ext["username"], ext["email"], code, ext["hash"])
        except integration_client.IntegrationError:
            raise HTTPException(502, "The verification service is temporarily unavailable. Please try again.")
        if not verified:
            auth.external_fail(key)
            _login_fails[ip] = recent + [now]
            raise HTTPException(401, "Wrong or expired code")
        auth.drop_pending(key)
        sess = {"username": ext["username"], "role": ext["role"], "email": ext["email"]}
    else:
        sess = auth.verify_pending(key, code)
        if not sess:
            _login_fails[ip] = recent + [now]
            raise HTTPException(401, "Wrong or expired code")
    log_activity(db, "login", "", user=sess)
    resp = JSONResponse({"ok": True})
    resp.set_cookie(auth.COOKIE, auth.make_token(sess["username"], sess["role"], sess.get("email", "")), max_age=auth.SESSION_SECONDS, httponly=True, samesite="lax")
    resp.delete_cookie(auth.PENDING)
    return resp

@app.post("/api/login/resend")
def login_resend(request: Request):
    key = request.cookies.get(auth.PENDING, "")
    pend = auth.peek_pending(key)
    if not pend:
        raise HTTPException(400, "Your code has expired - please sign in again")
    ext = auth.pending_external(key)
    if ext:
        # IT-driven 2FA: ask IT to send a fresh OTP and store its new hash.
        try:
            new_hash = integration_client.client_otp_resend(ext["username"], ext["email"])
        except integration_client.IntegrationError:
            raise HTTPException(502, "The verification service is temporarily unavailable. Please try again.")
        if not new_hash or not auth.external_set_hash(key, new_hash):
            raise HTTPException(429, "Too many codes requested - please sign in again")
        resp = JSONResponse({"ok": True, "sentTo": _mask_email(ext["email"])})
        resp.set_cookie(auth.PENDING, key, max_age=auth.OTP_SECONDS, httponly=True, samesite="lax")
        return resp
    code = auth.rotate_code(key)
    if code is None:
        raise HTTPException(429, "Too many codes requested - please sign in again")
    sent = _send_login_code(pend["email"], code)
    out = {"ok": True, "sentTo": _mask_email(pend["email"])}
    if not sent:
        out["devCode"] = code
    resp = JSONResponse(out)
    resp.set_cookie(auth.PENDING, key, max_age=auth.OTP_SECONDS, httponly=True, samesite="lax")
    return resp

@app.post("/api/logout")
def logout():
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(auth.COOKIE)
    resp.delete_cookie(auth.PENDING)
    return resp

@app.get("/otp")
def otp_page():
    return FileResponse(STATIC / "otp.html")

@app.get("/integration")
def integration_console(request: Request):
    """Admin-only API console: calls ONLY IT's API, endpoint by endpoint, showing live results/errors.
    No Google Sheet, no CSV. The per-endpoint calls are themselves admin/lab gated."""
    _require_user_admin(request)
    return FileResponse(STATIC / "integration-test.html")

@app.get("/")
def home():
    return FileResponse(STATIC / "index.html")

@app.get("/api/health")
def health():
    return {"status": "ok", "application": settings.app_name}

def _session_user(user: dict):
    """The UserView for the signed-in session. Resolved by the (username, email) pair, because a
    username is not unique on its own - two logins can share one and the email tells them apart."""
    return userstore.find_by_credentials((user or {}).get("username", "") or "", (user or {}).get("email", "") or "")

def _is_external(role: str) -> bool:
    """True for any external (non-staff) login: client center login or cross-client embryologist."""
    return role in (userstore.CLIENT_ROLE, userstore.EMBRYOLOGIST_ROLE)

@app.get("/api/whoami")
def whoami(request: Request, db: Session = Depends(get_db)):
    user = request.state.user or {}
    out = {"username": user.get("username") or "", "role": user.get("role") or "", "signedIn": settings.builtin_login}
    if _is_external(user.get("role", "")):
        u = _session_user(user)
        out["clientLabel"] = _client_label(u)
        # For embryologist logins, also expose their registered name for the welcome card
        if user.get("role") == userstore.EMBRYOLOGIST_ROLE and u:
            out["embryologistName"] = u.embryologist_name or u.username
    return out

def _client_label(u) -> str:
    """The name a client login's TRFs carry: the client, plus its branch for a branch-specific login."""
    if not u or not (u.client_name or "").strip():
        return ""
    return f"{u.client_name} – {u.client_branch}" if (u.client_branch or "").strip() else u.client_name

def _iso_utc(dt: datetime | None) -> str | None:
    return dt.replace(tzinfo=timezone.utc).isoformat() if dt else None

@app.get("/api/activity-log")
def activity_log(limit: int = 1000, db: Session = Depends(get_db)):
    rows = db.query(ActivityLog).order_by(ActivityLog.at.desc(), ActivityLog.id.desc()).limit(max(1, min(limit, 5000))).all()
    now = time.time()
    seen_pairs = (
        db.query(ActivityLog.username, ActivityLog.role)
        .filter(ActivityLog.username != "")
        .distinct()
        .all()
    )
    users = []
    for username, role in seen_pairs:
        last_active = db.query(func.max(ActivityLog.at)).filter(ActivityLog.username == username, ActivityLog.role == role).scalar()
        seen = _last_seen.get(role)
        users.append({
            "username": username, "role": role,
            "lastSeen": _iso_utc(last_active),
            "active": bool(seen and now - seen < ACTIVE_WINDOW_SECONDS),
        })
    events = [{"id": r.id, "at": _iso_utc(r.at), "username": r.username, "role": r.role, "action": r.action, "detail": r.detail} for r in rows]
    return {"users": users, "events": events}

@app.post("/api/labs")
def create_lab(data: LabCreate, db: Session = Depends(get_db)):
    obj = Lab(**data.model_dump()); db.add(obj); db.commit(); db.refresh(obj)
    return {"id": obj.id, "code": obj.code, "name": obj.name}

@app.get("/api/labs")
def labs(db: Session = Depends(get_db)):
    return [{"id": x.id, "code": x.code, "name": x.name} for x in db.query(Lab).all()]

@app.post("/api/cases")
def create_case(data: CaseCreate, db: Session = Depends(get_db)):
    obj = PatientCase(**data.model_dump()); db.add(obj); db.commit(); db.refresh(obj)
    return {"id": obj.id, "case_code": obj.case_code, "status": obj.status}

@app.get("/api/cases")
def cases(db: Session = Depends(get_db)):
    return [{"id": x.id, "case_code": x.case_code, "patient_ref": x.patient_ref, "lab_id": x.lab_id, "status": x.status} for x in db.query(PatientCase).all()]

@app.post("/api/samples")
def create_sample(data: SampleCreate, db: Session = Depends(get_db)):
    obj = EmbryoSample(**data.model_dump()); db.add(obj); db.commit(); db.refresh(obj)
    return {"id": obj.id, "sample_code": obj.sample_code, "status": obj.status}

@app.post("/api/tests")
def create_test(data: TestCreate, db: Session = Depends(get_db)):
    obj = PGTTest(**data.model_dump()); db.add(obj); db.commit(); db.refresh(obj)
    return {"id": obj.id, "test_type": obj.test_type, "result_status": obj.result_status}

@app.get("/api/dashboard")
def dashboard(db: Session = Depends(get_db)):
    return {
        "labs": db.query(func.count(Lab.id)).scalar(),
        "cases": db.query(func.count(PatientCase.id)).scalar(),
        "samples": db.query(func.count(EmbryoSample.id)).scalar(),
        "tests": db.query(func.count(PGTTest.id)).scalar(),
    }

# --- Frontend persistence: replaces the EmbryoMatrix UI's localStorage with real server storage ---

# Registry/batch stores that are fed by the Google Sheet. When SHEET_ENABLED=false these read as
# empty so the screens run on the API only - the stored rows are kept, so re-enabling restores them.
SHEET_FED_KEYS = {"embryomatrix-imported-cases", "embryomatrix-sequencing-runs", "embryomatrix-wga-batches"}

# ---------------------------------------------------------------------------
# IT-sourced batch data: group flat per-embryo rows into the same nested shape
# the frontend expects from the kv_store (sheetWga / sheetSeq).
# Cached in memory for _IT_BATCH_TTL seconds so we don't hit the API on every
# page load. The cache is busted automatically on TTL expiry; a server restart
# also clears it.
# ---------------------------------------------------------------------------
_it_batch_cache: dict = {}   # "wga"|"seq" -> {"data": list, "at": float}
_it_pgs_cache:   dict = {}   # "pgs"      -> {"data": list, "at": float}
_IT_BATCH_TTL = 300           # 5 minutes

def _iso_to_dmy(dt: str) -> str:
    """'2027-12-20T18:30:00.000Z' or '2027-12-20' → '20.12.2027' (batch-sheet date format)."""
    s = (dt or "")[:10]
    if len(s) == 10 and s[4] == "-":
        y, m, d = s.split("-")
        return f"{d}.{m}.{y}"
    return ""

def _iso_to_dmy_dash(dt: str) -> str:
    """'2027-12-20T18:30:00.000Z' or '2027-12-20' → '20-12-2027' (registry date format)."""
    s = (dt or "")[:10]
    if len(s) == 10 and s[4] == "-":
        y, m, d = s.split("-")
        return f"{d}-{m}-{y}"
    return ""

def _batchno_date(bn: str) -> str:
    """Extract processing date from batch numbers like PGS-025-16102026 → '16.10.2026'.
    Returns '' when no 8-digit date suffix is found (e.g. ES-4)."""
    import re as _re
    import datetime as _dt
    for run in _re.findall(r"\d+", str(bn or "")):
        if len(run) >= 8:
            d8 = run[-8:]
            try:
                date = _dt.date(int(d8[4:]), int(d8[2:4]), int(d8[:2]))
                return date.strftime("%d.%m.%Y")
            except ValueError:
                continue
    return ""

def _group_wga(rows: list) -> list:
    """Group flat per-embryo WGA rows by wga_batch_no → list of batch objects."""
    from collections import OrderedDict
    groups: dict = OrderedDict()
    for r in rows:
        bn = r.get("wga_batch_no") or ""
        if not bn:
            continue
        if bn not in groups:
            groups[bn] = {
                "runId": bn,
                "date": _batchno_date(bn),
                "instrument": r.get("instrument_name") or "",
                "instrumentId": r.get("instrument_id") or "",
                "kit": {
                    "process": "WGA",
                    "name": r.get("kit") or "",
                    "manufacturer": r.get("manufacturer") or "",
                    "lot": r.get("lot_no") or "",
                    "expiry": _iso_to_dmy(r.get("expiry_date") or ""),
                    "qty": str(r.get("quantity_used") or "").strip(),
                    "preparedBy": r.get("prepared_by") or "",
                    "checkedBy": r.get("checked_by") or "",
                },
                "samples": [],
            }
        groups[bn]["samples"].append({
            "patient": r.get("patient_name") or "",
            "embryo": r.get("embryo_tag") or "",
            "biopsy": _iso_to_dmy(r.get("biopsy_date") or ""),
            "received": _iso_to_dmy(r.get("received_date") or ""),
            "sampleType": r.get("sample_type") or "",
            "index": r.get("index") or "",
            "dnaConc": str(r.get("dna_concentration") or "").strip(),
            "purified": str(r.get("purified_wga_concentration") or "").strip(),
        })
    return list(groups.values())

def _group_seq(rows: list) -> list:
    """Group flat per-embryo SEQ rows by run_id → list of run objects."""
    from collections import OrderedDict
    groups: dict = OrderedDict()
    for r in rows:
        rid = r.get("run_id") or ""
        if not rid:
            continue
        if rid not in groups:
            groups[rid] = {
                "runId": rid,
                "date": _iso_to_dmy(r.get("run_date") or ""),
                "seqType": r.get("sequence_type") or r.get("seq_type") or "",
                "instrument": r.get("sequence_platform") or "",
                "instrumentId": r.get("instrument_id") or "",
                "operator": r.get("operator") or "",
                "kit": {
                    "process": "SEQUENCING",
                    "name": r.get("kit") or "",
                    "manufacturer": r.get("manufacturer") or "",
                    "lot": r.get("lot_no") or "",
                    "expiry": _iso_to_dmy(r.get("expiry_date") or ""),
                    "qty": str(r.get("quantity_used") or "").strip(),
                    "preparedBy": r.get("prepared_by") or "",
                    "checkedBy": r.get("checked_by") or "",
                },
                "samples": [],
            }
        groups[rid]["samples"].append({
            "patient": r.get("patient_name") or "",
            "embryo": r.get("embryo_tag") or "",
            "received": _iso_to_dmy(r.get("received_date") or ""),
            "dnaConc": str(r.get("dna_concentration") or "").strip(),
            "volume": str(r.get("volume") or "").strip(),
            "pool": r.get("pool_number") or "",
            "index": r.get("index") or "",
            "i7": r.get("i7") or "",
            "i5": r.get("i5") or "",
            "remarks": r.get("remarks") or "",
        })
    return list(groups.values())

def _build_pgs_rows(rows: list) -> list:
    """Map IT pgs_nipgs_sample_list rows to the lowercase space-separated field dict
    the frontend's field() helper reads from each registry row."""
    out = []
    for r in rows:
        out.append({
            "_it_id":                r.get("id"),           # IT's row PK — used by update_nipgs_sample_data
            "sample id":             r.get("sample_id") or "",
            "patient name":          r.get("patient_name") or "",
            "embryo name":           r.get("embryo_tag") or r.get("embryo_name") or "",
            "number of embryos":     "1",  # each IT row is one embryo
            "test name":             r.get("test_name") or "",
            "center name":           r.get("center_name") or "",
            "location":              r.get("location") or "",
            "age":                   str(r.get("age") or ""),
            "embryologist name":     r.get("embryologist_name") or "",
            "date of biopsy":        _iso_to_dmy_dash(r.get("date_of_biopsy") or ""),
            "date sample received":  _iso_to_dmy_dash(r.get("received_date") or ""),
            "received by":           r.get("received_by") or "",
            "box number":            r.get("box_number") or "",
            "remarks":               r.get("remarks") or "",
            "dna conc unpurified":   str(r.get("dna_conc_unpurified") or ""),
            "dna conc purified":     str(r.get("dna_conc_purified") or ""),
            "wga done on":           _iso_to_dmy_dash(r.get("wga_done_on") or ""),
            "wga done by":           r.get("wga_done_by") or "",
            "wga storage box":       r.get("wga_storage_box") or "",
            "kit detail":            r.get("kit_detail") or "",
            "seq platform":          r.get("sequence_platform") or "",
            "seq date":              _iso_to_dmy_dash(r.get("sequence_date") or ""),
            "run id":                r.get("run_id") or "",
            "ngs report":            _iso_to_dmy_dash(r.get("ngs_report") or ""),
            "attune upload":         _iso_to_dmy_dash(r.get("attune_upload") or ""),
            "report date":           _iso_to_dmy_dash(r.get("report_date") or ""),
            "report tentative date": _iso_to_dmy_dash(r.get("report_tentative_date") or ""),
            "report status":         r.get("report_status") or "",
            "month":                 r.get("month") or "",
            "transferred on":        _iso_to_dmy_dash(r.get("transferred_on") or ""),
            "transferred by":        r.get("transferred_by") or "",
            "transfer details":      r.get("transferred_details") or "",
            "embryo grade":          r.get("embryo_grade") or "",
            "karyotype":             r.get("karyotype") or "",
            "conclusion":            r.get("pgta_result") or "",
            "qc":                    r.get("qc") or "",
            "gender":                r.get("gender") or "",
            "sex chromosome":        r.get("sex_chromosome") or "",
            "autosomes":             r.get("autosomes") or "",
            "karyotype normal wf":   r.get("karyotype_normal_wf") or "",
            "mapd":                  str(r.get("mapd") or ""),
            "mtcopy":                str(r.get("mtcopy") or ""),
            "unique reads":          str(r.get("unique_reads") or ""),
            "bincv":                 str(r.get("bincv") or ""),
            "cnvmergecv":            str(r.get("cnvmergecv") or ""),
            "cnvpq":                 str(r.get("cnvpq") or ""),
        })
    return out

def _it_pgs_cached() -> list:
    """Return IT PGS registry rows, from cache or fresh API call."""
    cached = _it_pgs_cache.get("pgs")
    if cached and (time.time() - cached["at"]) < _IT_BATCH_TTL:
        return cached["data"]
    try:
        resp = integration_client.get_nipgs_sample_data()
        rows = resp.get("dataresponse", resp.get("response", [])) if isinstance(resp, dict) and resp.get("success") else []
        data = _build_pgs_rows(rows)
        _it_pgs_cache["pgs"] = {"data": data, "at": time.time()}
    except Exception as exc:
        logging.warning("IT PGS fetch failed: %s", exc)
        data = cached["data"] if cached else []
    return data

def _it_batches_cached(kind: str) -> list:
    """Return IT batch data for 'wga' or 'seq', from cache or fresh API call."""
    cached = _it_batch_cache.get(kind)
    if cached and (time.time() - cached["at"]) < _IT_BATCH_TTL:
        return cached["data"]
    try:
        if kind == "wga":
            resp = integration_client.get_batches_data()
            rows = resp.get("response", []) if isinstance(resp, dict) and resp.get("success") else []
            data = _group_wga(rows)
        else:
            resp = integration_client.get_sequence_data()
            rows = resp.get("response", []) if isinstance(resp, dict) and resp.get("success") else []
            data = _group_seq(rows)
        _it_batch_cache[kind] = {"data": data, "at": time.time()}
    except Exception as exc:
        logging.warning("IT batch fetch failed (%s): %s", kind, exc)
        data = cached["data"] if cached else []
    return data

@app.get("/api/store/{key}")
def get_store(key: str, request: Request, db: Session = Depends(get_db)):
    if not settings.sheet_enabled and key in SHEET_FED_KEYS:
        if key == "embryomatrix-wga-batches" and integration_client.configured():
            return {"value": _it_batches_cached("wga")}
        if key == "embryomatrix-sequencing-runs" and integration_client.configured():
            return {"value": _it_batches_cached("seq")}
        if key == "embryomatrix-imported-cases" and integration_client.configured():
            rows = _it_pgs_cached()
            user = getattr(request.state, "user", {}) or {}
            role = user.get("role", "")
            if role == userstore.CLIENT_ROLE:
                # Center login: show only samples from their center
                u = userstore.find_by_credentials(user.get("username", ""), user.get("email", ""))
                cn = ((u.client_name or "") if u else "").strip().lower()
                if cn:
                    rows = [r for r in rows if cn in (r.get("center name") or "").lower()]
            elif role == userstore.EMBRYOLOGIST_ROLE:
                # Cross-client embryologist: show all samples they handled across all centers
                u = userstore.find_by_credentials(user.get("username", ""), user.get("email", ""))
                en = ((u.embryologist_name or "") if u else "").strip().lower()
                if en:
                    rows = [r for r in rows if en in (r.get("embryologist name") or "").lower()]
            return {"value": rows}
        return {"value": []}
    row = db.get(KVStore, key)
    return {"value": row.value if row else None}

@app.put("/api/store/{key}")
def put_store(key: str, payload: KVValue, db: Session = Depends(get_db)):
    row = db.get(KVStore, key)
    if row:
        row.value = payload.value
    else:
        row = KVStore(key=key, value=payload.value)
        db.add(row)
    db.commit()
    return {"ok": True}

UPLOAD_LOG_KEY = "embryomatrix-upload-log"

@app.post("/api/upload-log")
def append_upload_log(payload: KVValue, request: Request, db: Session = Depends(get_db)):
    # Uploader comes from the login token, not the request body, so the log
    # always names the account that was actually signed in.
    user = request.state.user
    data = payload.value if isinstance(payload.value, dict) else {}
    entry = {
        "files": [str(f) for f in data.get("files", [])],
        "matched": int(data.get("matched", 0)),
        "at": data.get("at"),
        "by": user.get("username") or "",
        "role": user.get("role") or "",
    }
    row = db.get(KVStore, UPLOAD_LOG_KEY)
    log = list(row.value) if row and isinstance(row.value, list) else []
    log.append(entry)
    log_activity(db, "result_upload", f"{', '.join(entry['files'])} · {entry['matched']} sample(s) matched", user=user)
    if row:
        row.value = log
    else:
        db.add(KVStore(key=UPLOAD_LOG_KEY, value=log))
    db.commit()
    return {"value": log}

RESULT_FILES_KEY = "embryomatrix-result-files"

def _result_files(db: Session):
    row = db.get(KVStore, RESULT_FILES_KEY)
    return row, (list(row.value) if row and isinstance(row.value, list) else [])

def _save_result_files(db: Session, row, files):
    if row:
        row.value = files
    else:
        db.add(KVStore(key=RESULT_FILES_KEY, value=files))
    db.commit()

@app.post("/api/result-files")
def add_result_file(
    request: Request,
    id: str = Form(""),
    fileName: str = Form(""),
    run: str = Form(""),
    at: str = Form(""),
    samples: str = Form("[]"),
    sampleNames: str = Form("[]"),
    columns: str = Form("[]"),
    rows: str = Form("{}"),
    matched: int = Form(0),
    month: str = Form(""),
    file: UploadFile | None = File(None),
    db: Session = Depends(get_db),
):
    """Register an uploaded result file and the samples it filled in, so a later
    upload for the same samples can be refused until this one is deleted. The
    original spreadsheet itself is saved too (like images/protocols), so it can
    be synced out to the lab PC instead of only keeping the values we parsed
    from it."""
    user = request.state.user
    row, files = _result_files(db)
    stored_name = None
    if file is not None and file.filename:
        ext = Path(file.filename).suffix
        stored_name = storage.write_compressed(UPLOADS, f"{uuid.uuid4().hex}{ext}", file.file)
    entry = {
        "id": id or uuid.uuid4().hex,
        "fileName": fileName,
        "run": run,
        "at": at,
        "samples": json.loads(samples) if samples else [],
        "sampleNames": json.loads(sampleNames) if sampleNames else [],
        "matched": matched,
        "by": user.get("username") or "",
        "role": user.get("role") or "",
        "filePath": stored_name,
        # Month the result file belongs to (the folder it came from, e.g. "2026-01"). Drives the Month column and the Windows folder.
        "month": month if re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month or "") else "",
        # The result file's own columns and each embryo's row of values, for the Approve results page.
        "columns": [str(c)[:120] for c in (json.loads(columns) if columns else [])][:80],
        "rows": {str(k): [str(v)[:500] for v in (vals or [])][:80] for k, vals in (json.loads(rows) if rows else {}).items()},
        # Results from this file reach client logins only once approved (embryo key -> {by, at}).
        "needsApproval": True,
        "approvals": {},
    }
    if stored_name:
        entry.update({k: v for k, v in _read_file_columns(entry).items() if k != "columnsError"})
    files.append(entry)
    _save_result_files(db, row, files)
    return {"value": files}

@app.get("/api/result-files")
def list_result_files_for_sync(since: str = "", db: Session = Depends(get_db)):
    """For the lab PC sync script: every uploaded result file that actually has a
    stored original (older entries made before file storage was added have none)."""
    _, files = _result_files(db)
    files = [f for f in files if f.get("filePath")]
    if since:
        files = [f for f in files if str(f.get("at") or "") > since]
    files.sort(key=lambda f: str(f.get("at") or ""))
    pl = Placement(db)
    return [{
        "id": f["id"], "fileName": f.get("fileName"), "run": f.get("run"),
        "at": f.get("at"), "matched": f.get("matched"),
        "url": f"/uploads/{f['filePath']}",
        "relPath": f"{pl.file_result_folder(f)}/{_safe_name(f.get('fileName'), 'resultfile_' + str(f['id']))}",
    } for f in files]

@app.patch("/api/result-files/{file_id}/month")
def set_result_file_month(file_id: str, payload: KVValue, request: Request, db: Session = Depends(get_db)):
    month = str((payload.value or {}).get("month", "")) if isinstance(payload.value, dict) else ""
    if month and not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
        raise HTTPException(422, "month must look like 2026-01")
    row, files = _result_files(db)
    files = [dict(f) for f in files]   # copies: editing the stored dicts in place would hide the change from SQLAlchemy
    hit = next((f for f in files if f.get("id") == file_id), None)
    if not hit:
        raise HTTPException(404, "Not found")
    hit["month"] = month
    _save_result_files(db, row, files)
    log_activity(db, "result_month", f"{hit.get('fileName')} → month {month or 'auto'}", request=request)
    return {"id": file_id, "month": month}

def _clean_id(v) -> str:
    """Same as cleanId() in app.js: the identity form result keys are built from."""
    s = re.sub(r"(?:-NICS.*|_L\d+(?:_R\d+)?(?:_\d{4}-\d{2}-\d{2})?)$", "", str(v or "").upper(), flags=re.I)
    return re.sub(r"[^A-Z0-9]", "", s)

APPROVAL_MONTHS = 4   # Approve results lists the current month and the 3 before it

def _recent_months(n: int = APPROVAL_MONTHS) -> set:
    y, m = datetime.now().year, datetime.now().month
    out = set()
    for _ in range(n):
        out.add((y, m))
        y, m = (y, m - 1) if m > 1 else (y - 1, 12)
    return out

def _file_month(f: dict, rf_months: dict):
    """(year, month) of a result file: the same month as the Upload result list, else its upload date."""
    ym = rf_months.get(str(f.get("id")))
    if ym:
        return tuple(ym)
    try:
        d = datetime.fromisoformat(str(f.get("at") or "").replace("Z", "+00:00"))
        return (d.year, d.month)
    except ValueError:
        return None

def _needs_approval(f: dict, rf_months: dict | None = None) -> bool:
    """New uploads always go through approval. Files uploaded before approvals existed (no flag) do too, but only
    when they belong to the recent months the page lists; older ones count as approved."""
    if not f.get("id") or f.get("needsApproval") is False:
        return False
    if f.get("needsApproval") is True or rf_months is None:
        return True
    return _file_month(f, rf_months) in _recent_months()

_gate_months: dict = {"at": 0.0, "months": {}}

def _approval_gate(db: Session) -> dict:
    """fileId -> set of approved "patient|tag", for every file whose results need approval."""
    _, files = _result_files(db)
    months = {}
    if any(f.get("needsApproval") is None for f in files):   # only earlier uploads need the month map (cached: client pages call this)
        if time.time() - _gate_months["at"] > 300:
            _gate_months.update(at=time.time(), months=Placement(db).rf_months)
        months = _gate_months["months"]
    return {f["id"]: {"|".join(k.split("|")[:2]) for k in (f.get("approvals") or {})}
            for f in files if _needs_approval(f, months)}

@app.get("/api/result-approvals")
def list_result_approvals(request: Request, db: Session = Depends(get_db)):
    """Uploaded result files that need approval, each with its own columns and one row per embryo."""
    months = Placement(db).rf_months
    recent = _recent_months()
    left = _fill_missing_columns(db, budget_seconds=20, months=months)
    _, files = _result_files(db)
    out = []
    for f in files:
        # only the recent months are listed (a new upload still waiting for approval is listed whatever its month)
        if not _needs_approval(f, months):
            continue
        if _file_month(f, months) not in recent and not (f.get("needsApproval") is True and len(f.get("approvals") or {}) < len(f.get("samples") or [])):
            continue
        appr, rows, names = f.get("approvals") or {}, f.get("rows") or {}, f.get("sampleNames") or []
        red = f.get("red") or {}
        samples = [{"key": k, "name": names[i] if i < len(names) else "", "values": rows.get(k, []), "red": red.get(k, []),
                    "approved": appr.get(k)} for i, k in enumerate(f.get("samples") or [])]
        out.append({"id": f["id"], "fileName": f.get("fileName"), "run": f.get("run"), "at": f.get("at"),
                    "by": f.get("by"), "columns": f.get("columns") or [], "samples": samples,
                    "month": (lambda ym: f"{ym[0]}-{ym[1]:02d}" if ym else "")(_file_month(f, months)),
                    "columnsNote": "" if f.get("columns") else (f.get("columnsError") or ("" if f.get("filePath") else "the original file was not kept for this upload"))})
    out.sort(key=lambda x: str(x.get("at") or ""), reverse=True)
    role = (request.state.user or {}).get("role")
    span = sorted(recent)
    return {"files": out, "stillReading": left, "months": [f"{y}-{m:02d}" for y, m in (span[0], span[-1])],
            "monthTabs": [f"{y}-{m:02d}" for y, m in reversed(span)], "canApprove": (not settings.builtin_login) or role in RESULT_APPROVE_ROLES}

@app.post("/api/result-approvals")
def set_result_approvals(payload: KVValue, request: Request, db: Session = Depends(get_db)):
    """Approve (or, with approve=false, withdraw approval of) embryo results: {items: [{fileId, key}], approve}."""
    user = request.state.user or {}
    if settings.builtin_login and user.get("role") not in RESULT_APPROVE_ROLES:
        raise HTTPException(403, "Only an admin or senior executive can approve results")
    data = payload.value if isinstance(payload.value, dict) else {}
    approve = data.get("approve", True) is not False
    want: dict = {}
    for it in data.get("items") or []:
        if isinstance(it, dict) and it.get("fileId") and it.get("key"):
            want.setdefault(str(it["fileId"]), set()).add(str(it["key"]))
    with _rf_lock:
        db.expire_all()
        return _apply_approvals(db, request, user, want, approve)

def _apply_approvals(db: Session, request: Request, user: dict, want: dict, approve: bool):
    row, files = _result_files(db)
    months = Placement(db).rf_months
    files = [dict(f) for f in files]   # copies, so SQLAlchemy sees the JSON change
    stamp = {"by": user.get("username") or "", "at": datetime.now(timezone.utc).isoformat()}
    changed, names = 0, []
    for f in files:
        keys = want.get(f.get("id"))
        if not keys or not _needs_approval(f, months):
            continue
        appr = dict(f.get("approvals") or {})
        n0 = changed
        for k in keys & set(f.get("samples") or []):
            if approve and k not in appr:
                appr[k] = stamp; changed += 1
            elif not approve and k in appr:
                del appr[k]; changed += 1
        f["approvals"] = appr
        if changed > n0:
            names.append(f.get("fileName") or f["id"])
    if changed:
        _save_result_files(db, row, files)
        log_activity(db, "result_approve" if approve else "result_unapprove",
                     f"{changed} embryo result(s) {'approved' if approve else 'approval withdrawn'} · {', '.join(names)}", request=request)
    return {"changed": changed}

# Result-file entries live in one JSON value; every read-modify-write of it from these endpoints takes this lock,
# so an approval click and the column filler can't overwrite each other.
_rf_lock = threading.Lock()

def _read_file_columns(f: dict) -> dict:
    """Columns, values and red cells of a stored result file, as fields to merge into its entry ("styled" = colours read)."""
    try:
        data = storage.read_decompressed(UPLOADS / f["filePath"])
        cols, rows, red = result_columns.read_columns(data, f.get("fileName") or f["filePath"], f.get("sampleNames") or [], f.get("samples") or [])
        return {"columns": cols, "rows": rows, "red": red, "styled": True}
    except FileNotFoundError:
        err = "the stored copy of this file is missing"
    except Exception as exc:
        err = f"could not read its columns ({exc})"[:200]
    # a file whose columns came with the upload keeps them; it only goes without red marks
    return {"styled": True} if f.get("columns") else {"columnsError": err}

def _fill_missing_columns(db: Session, budget_seconds: float = 20, months: dict | None = None) -> int:
    """Read each stored result file once for its columns and red cells (files uploaded before these were saved).
    Stops after budget_seconds; returns how many files are still to read (the page asks again)."""
    start = time.time()
    _, files = _result_files(db)
    recent = _recent_months()
    todo = [f for f in files if _needs_approval(f, months) and _file_month(f, months or {}) in recent
            and not f.get("styled") and f.get("filePath") and not f.get("columnsError")]
    for n, f in enumerate(todo):
        if time.time() - start > budget_seconds:
            return len(todo) - n
        upd = _read_file_columns(f)
        with _rf_lock:
            db.expire_all()
            row, cur = _result_files(db)
            cur = [dict(x) for x in cur]
            hit = next((x for x in cur if x.get("id") == f["id"]), None)
            if hit is not None and not hit.get("styled"):
                hit.update(upd)
                _save_result_files(db, row, cur)
    return 0

@app.get("/api/result-file-months")
def result_file_months(db: Session = Depends(get_db)):
    """Which month each uploaded result file's run belongs to (same rule as its Windows folder), for the Upload result list."""
    pl = Placement(db)
    return {fid: {"year": ym[0], "month": ym[1]} for fid, ym in pl.rf_months.items()}

@app.delete("/api/result-files/{file_id}")
def delete_result_file(file_id: str, request: Request, db: Session = Depends(get_db)):
    row, files = _result_files(db)
    gone = next((f for f in files if f.get("id") == file_id), None)
    files = [f for f in files if f.get("id") != file_id]
    _save_result_files(db, row, files)
    if gone and gone.get("filePath"):
        path = UPLOADS / gone["filePath"]
        if path.exists():
            path.unlink()
    label = (gone or {}).get("fileName") or file_id
    log_activity(db, "result_delete", f"{label} · results removed from {len((gone or {}).get('samples', []))} embryo(s)", request=request)
    return {"value": files}

@app.post("/api/result-files/log-delete")
def log_legacy_result_delete(payload: KVValue, request: Request, db: Session = Depends(get_db)):
    # Earlier uploads (before file tracking) have no registry entry; still record who removed them.
    data = payload.value if isinstance(payload.value, dict) else {}
    log_activity(db, "result_delete", f"{data.get('fileName') or 'Earlier upload'} · results removed from {int(data.get('count', 0))} embryo(s)", request=request)
    return {"ok": True}

# --- Manual cell edits: written to the live "Edited samples" Google Sheet (edits_sheet.py)
# and kept in their own .xlsx as the local copy (cell_edits.py), not the database ---

def _embryo_edits(sample_id: str, embryo: str) -> dict:
    """Every saved edit of one embryo {column: value}: the Edits sheet's and this server's."""
    k = edits_sheet.record_key(sample_id, embryo)
    return {e["column"]: e["value"] for e in edits_sheet.merged_edits(cell_edits.list_edits())
            if edits_sheet.record_key(e.get("sampleId"), e.get("embryo")) == k}

@app.get("/api/cell-edits")
def get_cell_edits(db: Session = Depends(get_db)):
    local = cell_edits.list_edits()
    merged = edits_sheet.merged_edits(local)
    # Edits saved here that never reached the sheet (old deployment, offline) are sent again.
    missing = edits_sheet.missing_from_sheet(local)
    if missing:
        kv = db.get(KVStore, "embryomatrix-imported-cases")
        rows = kv.value if kv else []
        for e in missing:
            row = edits_sheet.full_row(rows, e["sampleId"], e["embryo"], _embryo_edits(e["sampleId"], e["embryo"]))
            if row:
                edits_sheet.push_edit(e, row)
    return merged

@app.get("/api/edits-sheet")
def get_edits_sheet():
    edits_sheet.fetch_edits()  # kicks off a background retry / re-read when stale
    return edits_sheet.status()

@app.post("/api/new-samples")
def post_new_sample(payload: NewSampleIn, request: Request, db: Session = Depends(get_db)):
    user = _require_lab_user(request)
    names = [str(n or "").strip()[:200] for n in payload.embryoNames][:50]
    values = {k: str(v or "").strip()[:500] for k, v in payload.model_dump(exclude={"embryoNames", "embryo"}).items()}
    if not values["sampleId"] or not values["patient"] or not values["test"]:
        raise HTTPException(400, "Anderson ID, patient name and test name are required")
    if not values.get("embryos"):
        raise HTTPException(400, "Number of embryos is required")
    if not values.get("receivedDate"):
        raise HTTPException(400, "Date sample received is required")
    if not values.get("biopsyDate"):
        raise HTTPException(400, "Date of biopsy is required")
    if not names or any(not n for n in names):
        raise HTTPException(400, "All embryo tags must be filled in")
    out = new_samples.add(values, names, user.get("username") or "Unknown")
    if not out["ok"]:
        d = out["duplicates"]
        raise HTTPException(409, f"{', '.join(d)} of {values['sampleId']} {'was' if len(d) == 1 else 'were'} already added")
    log_activity(db, "new_sample", f"{values['sampleId']} · {values['patient']} · {values['test']}", request=request)
    return out

@app.get("/api/batches")
def get_batches(request: Request):
    _require_lab_user(request)
    items = batches.listing()
    if any(not b.get("sent") for b in items):  # a batch the edits sheet missed is sent again
        threading.Thread(target=batches.retry_pending, daemon=True).start()
    return items

@app.post("/api/batches")
def post_batch(payload: dict, request: Request, db: Session = Depends(get_db)):
    user = _require_lab_user(request)
    try:
        b = batches.create(str(payload.get("kind", "")), payload.get("meta") or {}, payload.get("kit") or {},
                           payload.get("samples") or [], user.get("username") or "Unknown")
    except ValueError as ex:
        raise HTTPException(400, str(ex))
    log_activity(db, "batch_create", f"{'WGA batch' if b['kind'] == 'wga' else 'Seq run'} {b['meta']['batchNo']} · {len(b['samples'])} samples", request=request)
    return b

@app.delete("/api/batches/{batch_id}")
def delete_batch(batch_id: str, request: Request, db: Session = Depends(get_db)):
    _require_lab_user(request)
    hit = next((b for b in batches.listing() if b["id"] == batch_id), None)
    if not hit or not batches.delete(batch_id):
        raise HTTPException(404, "Batch not found")
    log_activity(db, "batch_delete", f"{'WGA batch' if hit['kind'] == 'wga' else 'Seq run'} {hit['meta']['batchNo']}", request=request)
    return {"ok": True}

@app.post("/api/batches/results")
async def post_batch_results(request: Request, file: UploadFile = File(...), db: Session = Depends(get_db)):
    """The downloaded batch file, filled in at the bench. Its values go on the batch (and its block in the edits
    sheet is re-written); the WGA concentrations also go on the embryos as edits, so the dashboard and the
    edits sheet's embryo rows show them like a value typed into the registry."""
    user = _require_lab_user(request)
    name = user.get("username") or "Unknown"
    data = await file.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        raise HTTPException(413, "File is too large (max 10 MB)")
    try:
        out = batches.apply_results(data, name)
    except ValueError as ex:
        raise HTTPException(400, str(ex))
    b = out["batch"]
    kv = db.get(KVStore, "embryomatrix-imported-cases")
    for s in out["changed"]:
        sid = s.get("editSid") or s.get("sampleId") or " ".join(x for x in (s.get("patient"), s.get("received")) if x)
        tag = s.get("editTag") or re.sub(r"[^A-Za-z0-9]", "", s.get("embryo", "")).upper()
        for col, k in (("dna conc unpurified", "dnaConc"), ("dna conc purified", "purified")):
            if not s.get(k):
                continue
            entry = cell_edits.save_edit(sample_id=sid, embryo=tag, column=col, value=s[k], user=name)
            if entry["oldValue"] == entry["value"]:
                continue
            row = edits_sheet.full_row(kv.value if kv else [], sid, tag, _embryo_edits(sid, tag))
            edits_sheet.push_edit(entry, row)
    noun = "WGA batch" if b["kind"] == "wga" else "Seq run"
    log_activity(db, "batch_results", f"{noun} {b['meta']['batchNo']} · results for {out['matched']} sample(s)"
                 + (f" · {len(out['unmatched'])} not matched" if out["unmatched"] else ""), request=request)
    return {"batch": b, "matched": out["matched"], "changed": len(out["changed"]), "unmatched": out["unmatched"]}

@app.get("/api/batches/{batch_id}/xlsx")
def batch_xlsx(batch_id: str, request: Request):
    _require_lab_user(request)
    hit = next((b for b in batches.listing() if b["id"] == batch_id), None)
    if not hit:
        raise HTTPException(404, "Batch not found")
    data, name = batches.xlsx(hit)
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})

@app.get("/api/new-samples/missing-trf")
def get_new_samples_missing_trf():
    """Samples added in Add sample with no TRF received date, one row per sample (newest first)."""
    by = {}
    for e in new_samples._load():
        v = e.get("values", {})
        if str(v.get("trfReceived", "")).strip():
            continue
        g = by.setdefault(v.get("sampleId", ""), {"sampleId": v.get("sampleId", ""), "patient": v.get("patient", ""), "test": v.get("test", ""),
                                                   "center": v.get("center", ""), "addedBy": e.get("addedBy", ""), "addedAt": e.get("addedAt", ""), "embryos": 0})
        g["embryos"] += 1
    return sorted(by.values(), key=lambda g: g["addedAt"], reverse=True)

@app.post("/api/batches/{batch_id}/samples")
def add_batch_sample(batch_id: str, payload: dict, request: Request, db: Session = Depends(get_db)):
    """Add a sample that was missed to an existing batch (its S. No. are renumbered). For batches made
    here the block is re-sent to the edits sheet; imported historical batches just update locally."""
    user = _require_lab_user(request)
    try:
        b = batches.add_sample(batch_id, payload.get("sample") or payload, user.get("username") or "Unknown")
    except ValueError as ex:
        raise HTTPException(400, str(ex))
    s = b["samples"][-1]
    log_activity(db, "batch_add_sample", f"{'WGA batch' if b['kind'] == 'wga' else 'Seq run'} {b['meta']['batchNo']}"
                 f" · added {s.get('embryo') or s.get('patient') or 'sample'}", request=request)
    return b

@app.post("/api/new-samples/trf")
async def upload_sample_trf(request: Request, sampleId: str = Form(...), patient: str = Form(""),
                            file: UploadFile = File(...), db: Session = Depends(get_db)):
    """The paper TRF for a sample added through Add sample - a PDF, or a photo / scan of it. It is kept with
    the other TRFs and pulled to the storage PC as TRFS/<sample id>_<patient>.<ext>."""
    user = _require_lab_user(request)
    sid, pat = sampleId.strip()[:200], patient.strip()[:255]
    if not sid:
        raise HTTPException(400, "Sample ID is required")
    data = await file.read(15 * 1024 * 1024 + 1)
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(413, "File is too large (max 15 MB)")
    if data[:5] == b"%PDF-":
        ext = "pdf"
    elif data[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        ext = "webp"
    else:
        raise HTTPException(415, "Please choose a PDF, JPG or PNG file")
    stored = storage.write_compressed_bytes(UPLOADS, f"sampletrf-{uuid.uuid4().hex}.{ext}", data)
    n = db.query(SampleTrf).filter(SampleTrf.sample_id == sid).count()
    row = SampleTrf(sample_id=sid, patient_name=pat, file_path=stored, uploaded_by=user.get("username") or "",
                    filename=f"{sid}{'' if n == 0 else f'_{n + 1}'}.{ext}")
    db.add(row); db.commit()
    log_activity(db, "sample_trf", f"{sid} · {pat} · TRF uploaded", request=request)
    return {"ok": True, "id": row.id}

@app.post("/api/cell-edits")
def post_cell_edit(payload: CellEditIn, request: Request, db: Session = Depends(get_db)):
    _require_can_edit_column(request, payload.column)
    user = request.state.user or {}
    try:
        entry = cell_edits.save_edit(
            sample_id=payload.sampleId, embryo=payload.embryo, column=payload.column,
            value=payload.value, user=user.get("username") or "Unknown",
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    where = f"{entry['sampleId']}" + (f" embryo {entry['embryo']}" if entry["embryo"] else "")
    log_activity(db, "cell_edit", f"{where} · {entry['column']}: '{entry['oldValue']}' → '{entry['value']}'", request=request)
    # The whole embryo row goes to the sheet, built here so it is identical whichever computer or
    # table layout the edit came from, and carries every edit of this embryo (the sheet's + this server's).
    kv = db.get(KVStore, "embryomatrix-imported-cases")
    row = edits_sheet.full_row(kv.value if kv else [], entry["sampleId"], entry["embryo"],
                               {**_embryo_edits(entry["sampleId"], entry["embryo"]), entry["column"]: entry["value"]}, payload.row)
    edits_sheet.retry_pending()
    entry["sheet"] = edits_sheet.push_edit(entry, row)
    return entry

@app.delete("/api/cell-edits")
def remove_cell_edit(sampleId: str, column: str, embryo: str = "", request: Request = None, db: Session = Depends(get_db)):
    _require_can_edit_column(request, column)
    ok = cell_edits.delete_edit(sampleId, embryo, column)
    edits_sheet.push_revert(sampleId, embryo, column)
    if ok:
        where = f"{sampleId}" + (f" embryo {embryo}" if embryo else "")
        log_activity(db, "cell_edit_revert", f"{where} · {column} reverted to sheet value", request=request)
    return {"ok": ok}

def _require_admin(request: Request):
    if (request.state.user or {}).get("role") not in USER_ADMIN_ROLES:
        raise HTTPException(403, "Only an admin or senior executive can reset logs")

def _require_result_editor(request: Request):
    if (request.state.user or {}).get("role") not in RESULT_EDIT_ROLES:
        raise HTTPException(403, "Only an admin, senior executive or team lead can edit results")

def _require_can_edit_column(request: Request, column: str):
    """Result editors may edit any editable column; a reporting_person may edit ONLY the
    report released date (NGS report date)."""
    role = (request.state.user or {}).get("role")
    if role in RESULT_EDIT_ROLES:
        return
    if role in REPORT_DATE_ROLES and (column or "").strip().lower() == REPORT_DATE_COLUMN:
        return
    raise HTTPException(403, "You can only edit the report released date")

@app.delete("/api/upload-log")
def reset_upload_log(request: Request, db: Session = Depends(get_db)):
    _require_admin(request)
    row = db.get(KVStore, UPLOAD_LOG_KEY)
    if row:
        row.value = []
    db.commit()
    log_activity(db, "log_reset", "Result upload log cleared", request=request)
    return {"value": []}

@app.delete("/api/activity-log")
def reset_activity_log(request: Request, db: Session = Depends(get_db)):
    _require_admin(request)
    db.query(ActivityLog).delete()
    db.commit()
    # Leave one entry behind so the log shows who cleared it (and so the
    # startup seed from the upload log doesn't refill an empty table).
    log_activity(db, "log_reset", "Activity log cleared", request=request)
    return {"ok": True}

def _prune_activity_log(db: Session) -> int:
    """Delete activity_log rows older than the configured retention window (default 7 days). Only
    this app's own table is touched - no other server logs. Leaves a marker row behind if the prune
    would empty the table, so the startup seeder does not refill it from the saved upload log."""
    days = settings.activity_log_retention_days
    if days <= 0:
        return 0
    cutoff = datetime.utcnow() - timedelta(days=days)
    n = db.query(ActivityLog).filter(ActivityLog.at < cutoff).delete(synchronize_session=False)
    if n and not db.query(ActivityLog.id).first():
        db.add(ActivityLog(username="", role="", action="log_retention",
                           detail=f"Entries older than {days} days auto-cleared"))
    db.commit()
    return n

@app.post("/api/cases/{case_code}/images")
def upload_case_images(
    case_code: str,
    request: Request,
    embryo_label: str = Form(""),
    files: list[UploadFile] = File(...),
    db: Session = Depends(get_db),
):
    saved = []
    for f in files:
        ext = Path(f.filename or "").suffix
        stored_name = f"{uuid.uuid4().hex}{ext}"
        disk_name = storage.write_compressed(UPLOADS, stored_name, f.file)
        img = CaseImage(
            case_code=case_code,
            embryo_label=embryo_label or None,
            filename=f.filename or stored_name,
            content_type=f.content_type or "application/octet-stream",
            file_path=disk_name,
        )
        db.add(img); db.commit(); db.refresh(img)
        saved.append({
            "id": img.id, "caseId": img.case_code, "embryo": img.embryo_label,
            "filename": img.filename, "url": f"/uploads/{img.file_path}",
            "addedAt": img.added_at.isoformat(),
        })
    where = f"case {case_code}" + (f", embryo {embryo_label}" if embryo_label else "")
    log_activity(db, "image_upload", f"{len(saved)} image(s) for {where}: {', '.join(x['filename'] for x in saved)}", request=request)
    return saved

@app.get("/api/images")
def list_all_images(since_id: int = 0, db: Session = Depends(get_db)):
    q = db.query(CaseImage)
    if since_id:
        q = q.filter(CaseImage.id > since_id)
    rows = q.order_by(CaseImage.added_at.desc()).all()
    # So the lab-PC sync script can place images under RUN_{run}\{case}\... once a
    # run is assigned, instead of always under the unassigned/staging path.
    case_codes = {r.case_code for r in rows}
    run_by_case = dict(
        db.query(CaseRunAssignment.case_code, CaseRunAssignment.run_id)
        .filter(CaseRunAssignment.case_code.in_(case_codes)).all()
    ) if case_codes else {}
    pl = Placement(db)
    def image_path(r):
        prefix = f"{_safe_name(r.embryo_label)}_" if r.embryo_label and not r.embryo_label.lower().startswith("general") else ""
        return f"{pl.case_folder(r.case_code)}/{prefix}{r.id}_{_safe_name(r.filename, f'image{r.id}')}"
    return [{
        "id": r.id, "caseId": r.case_code, "embryo": r.embryo_label,
        "filename": r.filename, "url": f"/uploads/{r.file_path}",
        "addedAt": r.added_at.isoformat(), "runId": run_by_case.get(r.case_code),
        "relPath": image_path(r),
    } for r in rows]

@app.get("/api/cases/{case_code}/images")
def list_case_images(case_code: str, db: Session = Depends(get_db)):
    rows = db.query(CaseImage).filter(CaseImage.case_code == case_code).order_by(CaseImage.added_at.desc()).all()
    return [{
        "id": r.id, "caseId": r.case_code, "embryo": r.embryo_label,
        "filename": r.filename, "url": f"/uploads/{r.file_path}",
        "addedAt": r.added_at.isoformat(),
    } for r in rows]

@app.post("/api/images/{image_id}/replace")
def replace_image(image_id: int, request: Request, file: UploadFile = File(...), db: Session = Depends(get_db)):
    """Swap an image for a new file. Kept on the same case + embryo; stored as a NEW row so the lab-PC sync downloads
    the new picture (it never deletes local copies, so the old file stays on that PC)."""
    old = db.get(CaseImage, image_id)
    if not old:
        raise HTTPException(404, "Not found")
    if not (file.content_type or "").startswith("image/"):
        raise HTTPException(422, "Please choose an image file")
    ext = Path(file.filename or "").suffix
    disk_name = storage.write_compressed(UPLOADS, f"{uuid.uuid4().hex}{ext}", file.file)
    new = CaseImage(case_code=old.case_code, embryo_label=old.embryo_label, filename=file.filename or disk_name,
                    content_type=file.content_type or "application/octet-stream", file_path=disk_name)
    old_path = UPLOADS / old.file_path
    old_name = old.filename
    db.add(new); db.delete(old); db.commit(); db.refresh(new)
    if old_path.exists():
        old_path.unlink()
    log_activity(db, "image_replace", f"{old_name} → {new.filename} on case {new.case_code}" + (f", embryo {new.embryo_label}" if new.embryo_label else ""), request=request)
    return {"id": new.id, "caseId": new.case_code, "embryo": new.embryo_label, "filename": new.filename,
            "url": f"/uploads/{new.file_path}", "addedAt": new.added_at.isoformat()}

@app.delete("/api/images/{image_id}")
def delete_image(image_id: int, request: Request, db: Session = Depends(get_db)):
    img = db.get(CaseImage, image_id)
    if not img:
        raise HTTPException(404, "Not found")
    path = UPLOADS / img.file_path
    if path.exists():
        path.unlink()
    detail = f"{img.filename} from case {img.case_code}" + (f", embryo {img.embryo_label}" if img.embryo_label else "")
    db.delete(img); db.commit()
    log_activity(db, "image_delete", detail, request=request)
    return {"ok": True}

# --- Case run assignment: manually links a case to a sequencing run so the lab-PC
# sync script can move that case's TRF/images out of staging into a run folder. ---

@app.patch("/api/cases/{case_code}/run")
def assign_case_run(case_code: str, payload: KVValue, request: Request, db: Session = Depends(get_db)):
    run_id = str((payload.value or {}).get("runId", "")).strip() if isinstance(payload.value, dict) else ""
    if not run_id:
        raise HTTPException(400, "runId is required")
    user = request.state.user or {}
    row = db.get(CaseRunAssignment, case_code)
    if row:
        row.run_id = run_id
        row.assigned_by = user.get("username") or ""
    else:
        db.add(CaseRunAssignment(case_code=case_code, run_id=run_id, assigned_by=user.get("username") or ""))
    db.commit()
    log_activity(db, "case_run_assign", f"{case_code} → RUN {run_id}", request=request)
    return {"caseCode": case_code, "runId": run_id}

@app.get("/api/case-runs")
def list_case_runs(db: Session = Depends(get_db)):
    """For the lab-PC sync script: every case's assigned run, so it can decide
    which cases' staged files need to move into a run folder."""
    rows = db.query(CaseRunAssignment).all()
    return [{"caseCode": r.case_code, "runId": r.run_id, "assignedAt": r.assigned_at.isoformat()} for r in rows]

# --- Sample remarks: a free-text reason-for-delay note per overdue-table row
# (patient+sample+embryo key - see odRowKey in app.js). ---

@app.patch("/api/sample-remarks/{row_key}")
def set_sample_remark(row_key: str, payload: KVValue, request: Request, db: Session = Depends(get_db)):
    remark = str((payload.value or {}).get("remark", "")).strip() if isinstance(payload.value, dict) else ""
    user = request.state.user or {}
    row = db.get(SampleRemark, row_key)
    if row:
        row.remark = remark
        row.updated_by = user.get("username") or ""
    else:
        db.add(SampleRemark(row_key=row_key, remark=remark, updated_by=user.get("username") or ""))
    db.commit()
    log_activity(db, "sample_remark", f"{row_key}: {remark[:140]}", request=request)
    return {"rowKey": row_key, "remark": remark}

@app.get("/api/sample-remarks")
def list_sample_remarks(db: Session = Depends(get_db)):
    rows = db.query(SampleRemark).filter(SampleRemark.remark != "").all()
    return [{"rowKey": r.row_key, "remark": r.remark, "updatedBy": r.updated_by, "updatedAt": r.updated_at.isoformat()} for r in rows]

# --- Protocol documents: lab-uploaded SOPs shown as separate cards in the Protocols tab ---

@app.post("/api/protocols")
def upload_protocol(
    request: Request,
    title: str = Form(""),
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
):
    ext = Path(file.filename or "").suffix
    stored_name = f"{uuid.uuid4().hex}{ext}"
    disk_name = storage.write_compressed(UPLOADS, stored_name, file.file)
    doc = ProtocolDocument(
        title=title or Path(file.filename or stored_name).stem,
        filename=file.filename or stored_name,
        content_type=file.content_type or "application/octet-stream",
        file_path=disk_name,
    )
    db.add(doc); db.commit(); db.refresh(doc)
    log_activity(db, "protocol_upload", f"{doc.title} ({doc.filename})", request=request)
    return {
        "id": doc.id, "title": doc.title, "filename": doc.filename,
        "url": f"/uploads/{doc.file_path}", "uploadedAt": doc.uploaded_at.isoformat(),
    }

@app.get("/api/protocols")
def list_protocols(since_id: int = 0, db: Session = Depends(get_db)):
    q = db.query(ProtocolDocument)
    if since_id:
        q = q.filter(ProtocolDocument.id > since_id)
    rows = q.order_by(ProtocolDocument.uploaded_at.desc()).all()
    return [{
        "id": r.id, "title": r.title, "filename": r.filename,
        "url": f"/uploads/{r.file_path}", "uploadedAt": r.uploaded_at.isoformat(),
    } for r in rows]

@app.delete("/api/protocols/{protocol_id}")
def delete_protocol(protocol_id: int, request: Request, db: Session = Depends(get_db)):
    doc = db.get(ProtocolDocument, protocol_id)
    if not doc:
        raise HTTPException(404, "Not found")
    path = UPLOADS / doc.file_path
    if path.exists():
        path.unlink()
    detail = f"{doc.title} ({doc.filename})"
    db.delete(doc); db.commit()
    log_activity(db, "protocol_delete", detail, request=request)
    return {"ok": True}

# --- Digital TRF: the PGT test requisition form, filled in on the app's TRFs tab ---
# Like the rest of this app it has no login of its own and relies on the gated proxy in
# front of it; TRFs hold Aadhaar numbers, so that must be in place before go-live.

TRF_TESTS = {
    "PGT-A": "Preimplantation Genetic Testing - Aneuploidies (PGT-A)",
    "EMBRYO_SURE": "Embryo Sure - PGT-A (CNV with SNP)",
    "PGT-SR": "Preimplantation Genetic Testing - Structural Rearrangements (PGT-SR)",
    "PGT-HLA": "Preimplantation Genetic Testing - HLA C typing",
    # PGT-M requisition form
    "PGT-M": "Mutation only",
    "PGT-A+M": "Aneuploidies + Mutation (PGT-A+M)",
    "PGT-A+M+HLA": "Aneuploidies + Mutation + HLA matching (PGT-A+M + HLA)",
}
TRF_TEXT_FIELDS = (
    "biopsyDate", "referringDoctor", "hospital", "address", "phone", "email",
    "patientName", "patientDob", "uhid", "aadhaar", "husbandName", "husbandDob", "patientEmail",
    "collectionDate", "collectionTime", "biopsyDay", "donorAge", "testIndication", "clinicalHistory",
    "maternalKaryotype", "paternalKaryotype", "biopsyTime", "maternalGenotype", "paternalGenotype", "ivfLabContact", "rebiopsy", "embryologistName", "embryologistEmail",
    # Form G (PNDT Act consent)
    "consentRelation", "consentGuardianName", "consentAge", "patientAddress", "consentDate", "consentPlace",
    "companionName", "companionAddress", "companionRelation", "gynaecologistName", "gynaecologistRegNo",
    "explanationDate", "geneticClinicName", "geneticClinicAddress", "geneticClinicRegNo",
    # Outcome follow-up consent (asked now; the pregnancy results themselves come later, outside the TRF)
    "followupConsent", "followupContact", "followupPhoneEmail", "followupExpected",
)
TRF_EMBRYO_FIELDS = ("label", "grade", "cells", "day", "intact", "comments")
TRF_IMG_RE = re.compile(r"^[0-9a-f]{32}\.(jpg|png|webp)$")
TRF_IMG_MAX_PER_EMBRYO = 6
_trf_img_recent: dict[str, list[float]] = {}
TRF_STATUSES = ("New", "Approved", "Rejected")
_trf_recent: dict[str, list[float]] = {}  # client IP -> recent submit times, for a simple rate limit

def _require_lab_user(request: Request):
    user = request.state.user or {}
    if user.get("role") == "sync":  # the lab-PC file sync key never reads TRFs
        raise HTTPException(403, "Not allowed")
    return user

def _clean_trf(raw: dict) -> dict:
    s = lambda v, n=2000: str(v or "").strip()[:n]
    data = {k: s(raw.get(k)) for k in TRF_TEXT_FIELDS}
    data["formType"] = "PGT-M" if raw.get("formType") == "PGT-M" else "PGT-A"
    data["aadhaar"] = "".join(ch for ch in data["aadhaar"] if ch.isdigit())
    data["tests"] = [t for t in (raw.get("tests") or []) if t in TRF_TESTS]
    data["gametes"] = [g for g in (raw.get("gametes") or []) if g in ("Self", "Donor Sperm", "Donor Oocyte")]
    data["dryRun"] = bool(raw.get("dryRun"))
    data["followupConsent"] = data["followupConsent"] if data["followupConsent"] in ("Yes", "No") else ""
    embryos = []
    for e in (raw.get("embryos") or [])[:60]:
        row = {k: s((e or {}).get(k), 500) for k in TRF_EMBRYO_FIELDS}
        imgs = [i for i in ((e or {}).get("images") or []) if isinstance(i, str) and TRF_IMG_RE.match(i)
                and (UPLOADS / f"trfimg-{i}.gz").is_file()][:TRF_IMG_MAX_PER_EMBRYO]
        if any(row.values()) or imgs:
            if imgs:
                row["images"] = imgs
            embryos.append(row)
    data["embryos"] = embryos
    return data

SIGNED_COPY_DEADLINE = timedelta(hours=24)

def _signed_overdue(t: TrfSubmission) -> bool:
    """The patient-signed copy is optional, so a TRF is never overdue for it."""
    return False

def _trf_summary(t: TrfSubmission) -> dict:
    d = t.data or {}
    return {
        "id": t.id, "ref": t.ref, "submittedAt": _iso_utc(t.submitted_at), "status": t.status,
        "clinic": t.clinic, "patient": t.patient_name, "doctor": d.get("referringDoctor", ""),
        "tests": d.get("tests", []), "formType": d.get("formType", "PGT-A"), "biopsyDate": d.get("biopsyDate", ""), "embryos": len(d.get("embryos", [])),
        "statusBy": t.status_by, "statusAt": _iso_utc(t.status_at), "statusNote": t.status_note or "",
        "caseCode": t.case_code, "pdfUrl": f"/api/trf/{t.id}/pdf" if t.pdf_file_path else None,
        "submittedBy": t.submitted_by or "",
        "signedUrl": f"/api/trf/{t.id}/signed" if t.signed_file_path else None, "signedName": t.signed_filename or "",
        "signedAt": _iso_utc(t.signed_at), "signedBy": t.signed_by or "",
        "signedOverdue": _signed_overdue(t),
    }

def _generate_trf_pdf(db: Session, t: TrfSubmission):
    """Best-effort: a PDF render failure shouldn't fail the submission itself -
    the data is already saved either way."""
    try:
        # A short locale-style stamp, like the browser's toLocaleString() - the raw ISO
        # timestamp is too long for the template's ref box and wraps/overlaps.
        submitted = t.submitted_at.strftime("%d/%m/%Y, %I:%M:%S %p")
        meta = {"ref": t.ref, "submittedAt": submitted}
        try:  # the paper template itself, filled in
            pdf_bytes = trf_fill.render_trf_filled_pdf(t.data or {}, meta)
        except Exception as fill_exc:
            print(f"TRF template fill failed for {t.ref}, using the HTML layout: {fill_exc}")
            pdf_bytes = trf_pdf.render_trf_pdf(t.data or {}, meta)
        stored_name = f"{uuid.uuid4().hex}.pdf"
        disk_name = storage.write_compressed_bytes(UPLOADS, stored_name, pdf_bytes)
        t.pdf_filename, t.pdf_file_path = f"{t.ref}.pdf", disk_name
        db.commit()
    except Exception as exc:
        print(f"TRF PDF render failed for {t.ref}: {exc}")

@app.post("/api/trf")
async def submit_trf(request: Request, db: Session = Depends(get_db)):
    body = await request.body()
    if len(body) > 200_000:
        raise HTTPException(413, "Form is too large")
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "")).split(",")[0].strip()
    now = time.time()
    recent = [t for t in _trf_recent.get(ip, []) if now - t < 3600]
    if len(recent) >= 30:
        raise HTTPException(429, "Too many submissions from this network. Please try again later.")
    try:
        raw = json.loads(body or b"{}")
    except ValueError:
        raise HTTPException(400, "Invalid form data")
    data = _clean_trf(raw if isinstance(raw, dict) else {})
    cu = request.state.user or {}
    if _is_external(cu.get("role", "")):  # external login (client/embryologist) can only send TRFs in their own name
        label = _client_label(_session_user(cu))
        if label:
            data["hospital"] = label
    missing = [label for key, label in (("hospital", "Hospital / IVF centre"), ("referringDoctor", "Referring doctor"),
               ("phone", "Phone"), ("email", "Email"), ("patientName", "Patient name"), ("biopsyDate", "Date of biopsy")) if not data[key]]
    if not data["tests"]:
        missing.append("Test requested")
    if not data["embryos"]:
        missing.append("At least one embryo in the biopsy worksheet")
    if data["email"] and (not mailer.clean_addresses(data["email"]) or any(
            x and not mailer.clean_addresses(x) for x in re.split(r"[,;\s]+", data["email"]))):
        raise HTTPException(422, "Please enter a valid email address")
    if data["aadhaar"] and len(data["aadhaar"]) != 12:
        raise HTTPException(422, "Aadhaar number must be 12 digits")
    if missing:
        raise HTTPException(422, "Please fill in: " + ", ".join(missing))
    ref = ""
    for _ in range(10):
        ref = f"TRF-{datetime.utcnow():%y%m%d}-{secrets.token_hex(2).upper()}"
        if not db.query(TrfSubmission.id).filter(TrfSubmission.ref == ref).first():
            break
    t = TrfSubmission(ref=ref, clinic=data["hospital"][:255], patient_name=data["patientName"][:255], data=data,
                      submitted_by=(request.state.user or {}).get("username") or "")
    db.add(t); db.commit(); db.refresh(t)
    _generate_trf_pdf(db, t)
    _create_followup_from_trf(db, t, (request.state.user or {}).get("username") or "")
    _trf_recent[ip] = recent + [now]
    log_activity(db, "trf_submit", f"{t.ref} · {t.patient_name} · {t.clinic}", request=request)
    return {"id": t.id, "ref": t.ref, "submittedAt": _iso_utc(t.submitted_at)}

@app.post("/api/trf-image")
async def upload_trf_image(request: Request, file: UploadFile = File(...)):
    """A photo of one embryo, attached to a TRF being filled in on the public form. The form sends
    back the returned id with the embryo row; only lab users can view it (GET /api/trf-image/{id})."""
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "")).split(",")[0].strip()
    now = time.time()
    recent = [t for t in _trf_img_recent.get(ip, []) if now - t < 3600]
    if len(recent) >= 150:
        raise HTTPException(429, "Too many images from this network. Please try again later.")
    data = await file.read(8 * 1024 * 1024 + 1)
    if len(data) > 8 * 1024 * 1024:
        raise HTTPException(413, "Image is too large (max 8 MB)")
    if data[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        ext = "webp"
    else:
        raise HTTPException(415, "Please choose a JPG, PNG or WebP image")
    name = f"{uuid.uuid4().hex}.{ext}"
    storage.write_compressed_bytes(UPLOADS, f"trfimg-{name}", data)
    _trf_img_recent[ip] = recent + [now]
    return {"id": name}

@app.get("/api/trf-image/{name}")
def get_trf_image(name: str, request: Request):
    _require_lab_user(request)
    if not TRF_IMG_RE.match(name):
        raise HTTPException(404, "Not found")
    full = (UPLOADS / f"trfimg-{name}.gz").resolve()
    if UPLOADS.resolve() not in full.parents or not full.is_file():
        raise HTTPException(404, "Not found")
    mt = {"jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}[name.rsplit(".", 1)[1]]
    return Response(content=storage.read_decompressed(full), media_type=mt, headers={"Cache-Control": "private, max-age=86400"})

@app.get("/api/trf")
def list_trfs(request: Request, db: Session = Depends(get_db)):
    _require_lab_user(request)
    rows = db.query(TrfSubmission).order_by(TrfSubmission.submitted_at.desc()).all()
    return [_trf_summary(t) for t in rows]

@app.get("/api/trf/{trf_id}")
def get_trf(trf_id: int, request: Request, db: Session = Depends(get_db)):
    _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t:
        raise HTTPException(404, "Not found")
    return {**_trf_summary(t), "data": t.data}

@app.delete("/api/trf/{trf_id}")
def delete_trf(trf_id: int, request: Request, db: Session = Depends(get_db)):
    """Permanently removes a submitted TRF and its stored PDF."""
    _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t:
        raise HTTPException(404, "Not found")
    ref, patient, pdf, signed = t.ref, t.patient_name, t.pdf_file_path, t.signed_file_path
    images = [i for e in (t.data or {}).get("embryos", []) for i in e.get("images", [])]
    db.delete(t)
    db.commit()
    for i in images:
        p = (UPLOADS / f"trfimg-{i}.gz").resolve()
        if UPLOADS.resolve() in p.parents and p.is_file():
            p.unlink()
    for f in (pdf, signed):
        if f:
            path = (UPLOADS / f).resolve()
            if UPLOADS.resolve() in path.parents and path.is_file():
                path.unlink()
    log_activity(db, "trf_delete", f"{ref} · {patient} deleted", request=request)
    return {"ok": True}

_trf_preview_recent: dict[str, list[float]] = {}

@app.post("/api/trf/preview-pdf")
async def preview_trf_pdf(request: Request):
    """The TRF as the filled paper template, straight from the entered data (nothing is saved) - used by
    Preview and Print / PDF in the app."""
    body = await request.body()
    if len(body) > 200_000:
        raise HTTPException(413, "Form is too large")
    ip = (request.headers.get("x-forwarded-for") or (request.client.host if request.client else "")).split(",")[0].strip()
    now = time.time()
    recent = [t for t in _trf_preview_recent.get(ip, []) if now - t < 600]
    if len(recent) >= 40:
        raise HTTPException(429, "Too many previews. Please wait a few minutes.")
    _trf_preview_recent[ip] = recent + [now]
    try:
        raw = json.loads(body or b"{}")
    except ValueError:
        raise HTTPException(400, "Invalid form data")
    data = _clean_trf((raw.get("data") if isinstance(raw, dict) else None) or {})
    meta_in = raw.get("meta") if isinstance(raw, dict) and isinstance(raw.get("meta"), dict) else {}
    meta = {"ref": str(meta_in.get("ref") or "")[:40], "submittedAt": str(meta_in.get("submittedAtText") or "")[:40]}
    try:
        pdf = trf_fill.render_trf_filled_pdf(data, meta)
    except Exception as exc:
        print(f"TRF preview failed: {exc}")
        raise HTTPException(500, "The TRF could not be rendered")
    return Response(content=pdf, media_type="application/pdf", headers={"Content-Disposition": 'inline; filename="TRF.pdf"'})

def _can_touch_signed(user: dict, t: TrfSubmission):
    """Staff may use any TRF's signed copy; an external login only the forms they submitted themselves."""
    if _is_external(user.get("role", "")) and (t.submitted_by or "") != (user.get("username") or ""):
        raise HTTPException(403, "You can only use the TRFs you submitted")

@app.get("/api/my-trfs")
def my_trfs(request: Request, db: Session = Depends(get_db)):
    """The signed-in embryologist's own submitted TRFs (no patient detail beyond the summary)."""
    user = _require_lab_user(request)
    rows = db.query(TrfSubmission).filter(TrfSubmission.submitted_by == (user.get("username") or "")) \
        .order_by(TrfSubmission.submitted_at.desc()).limit(200).all()
    return [_trf_summary(t) for t in rows]

@app.post("/api/trf/{trf_id}/signed")
async def upload_signed_trf(trf_id: int, request: Request, file: UploadFile = File(...), db: Session = Depends(get_db)):
    """The printed TRF, signed by the patient, scanned (PDF or photo). Replaces an earlier upload."""
    user = _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t:
        raise HTTPException(404, "Not found")
    _can_touch_signed(user, t)
    data = await file.read(15 * 1024 * 1024 + 1)
    if len(data) > 15 * 1024 * 1024:
        raise HTTPException(413, "File is too large (max 15 MB)")
    if data[:5] == b"%PDF-":
        ext = "pdf"
    elif data[:3] == b"\xff\xd8\xff":
        ext = "jpg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        ext = "png"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        ext = "webp"
    else:
        raise HTTPException(415, "Please upload a PDF, JPG or PNG scan")
    old = t.signed_file_path
    t.signed_file_path = storage.write_compressed_bytes(UPLOADS, f"signed-{uuid.uuid4().hex}.{ext}", data)
    t.signed_filename = f"{t.ref}-signed.{ext}"
    t.signed_at, t.signed_by = datetime.utcnow(), user.get("username") or ""
    db.commit()
    if old:
        p = (UPLOADS / old).resolve()
        if UPLOADS.resolve() in p.parents and p.is_file():
            p.unlink()
    log_activity(db, "trf_signed", f"{t.ref} · {t.patient_name} · signed copy uploaded", request=request)
    return _trf_summary(t)

@app.get("/api/trf/{trf_id}/signed")
def download_signed_trf(trf_id: int, request: Request, db: Session = Depends(get_db)):
    user = _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t or not t.signed_file_path:
        raise HTTPException(404, "Not found")
    _can_touch_signed(user, t)
    full = (UPLOADS / t.signed_file_path).resolve()
    if UPLOADS.resolve() not in full.parents or not full.is_file():
        raise HTTPException(404, "Not found")
    ext = (t.signed_filename or "x.pdf").rsplit(".", 1)[-1]
    mt = {"pdf": "application/pdf", "jpg": "image/jpeg", "png": "image/png", "webp": "image/webp"}.get(ext, "application/octet-stream")
    safe = re.sub(r'[^A-Za-z0-9._ -]+', "", f"TRF {t.ref} {t.patient_name} signed".strip()) or "TRF signed"
    return Response(content=storage.read_decompressed(full), media_type=mt,
                    headers={"Content-Disposition": f'inline; filename="{safe}.{ext}"'})

@app.get("/api/trf/{trf_id}/pdf")
def download_trf_pdf(trf_id: int, request: Request, db: Session = Depends(get_db)):
    """The TRF's PDF as a normal .pdf download named after the TRF (the stored copy is gzip-compressed at rest)."""
    _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t or not t.pdf_file_path:
        raise HTTPException(404, "Not found")
    full = (UPLOADS / t.pdf_file_path).resolve()
    if UPLOADS.resolve() not in full.parents or not full.is_file():
        raise HTTPException(404, "Not found")
    safe = re.sub(r'[^A-Za-z0-9._ -]+', "", f"TRF {t.ref} {t.patient_name}".strip()) or "TRF"
    return Response(content=storage.read_decompressed(full), media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{safe}.pdf"'})

def _trf_email_text(t: TrfSubmission, status: str):
    """Plain text + HTML bodies of the approved / not approved notice to the client."""
    d = t.data or {}
    who = d.get("referringDoctor") or t.clinic or "Sir/Madam"
    when = t.submitted_at.strftime("%d %b %Y")
    note = (t.status_note or "").strip()
    if status == "Approved":
        head = f"Your Test Requisition Form {t.ref} has been approved."
        lines = [f"The TRF for patient {t.patient_name} (submitted {when}) has been approved by Anderson Diagnostics & Labs."]
        if note:
            lines.append(f"Remark: {note}")
        if not t.signed_file_path:
            lines.append("We have not yet received the patient-signed copy of this TRF. Please print it, have the patient sign it, and upload the scanned copy.")
    else:
        head = f"Your Test Requisition Form {t.ref} could not be approved."
        lines = [f"The TRF for patient {t.patient_name} (submitted {when}) could not be approved by Anderson Diagnostics & Labs.",
                 f"Reason: {note or 'not specified'}", "Please correct the form and submit it again."]
    text = f"Dear {who},\n\n" + "\n\n".join(lines) + "\n\nRegards,\nAnderson Diagnostics & Labs\n"
    e = html.escape
    body = "".join(f"<p>{e(l)}</p>" for l in lines)
    colour = "#0a7180" if status == "Approved" else "#b83a2e"
    page = (f'<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1b2a33;max-width:560px">'
            f'<p>Dear {e(who)},</p><h3 style="margin:16px 0;color:{colour}">{e(head)}</h3>{body}'
            f'<p style="margin-top:24px">Regards,<br>Anderson Diagnostics &amp; Labs</p></div>')
    subject = f"TRF {'approved' if status == 'Approved' else 'not approved'} - {t.ref} ({t.patient_name})"
    return subject, text, page

def _send_trf_mail(t: TrfSubmission, label: str, subject: str, text: str, page: str) -> str:
    """Emails the clinic / embryologist addresses typed on the TRF. Returns 'sending' (queued in the background),
    'no-address' or 'not-configured'; every result is written to the activity log."""
    d = t.data or {}
    to = mailer.clean_addresses(d.get("email"), d.get("embryologistEmail"))
    if not to:
        return "no-address"
    if not mailer.configured():
        return "not-configured"
    ref, patient = t.ref, t.patient_name

    def work():
        db = SessionLocal()
        try:
            try:
                mailer.send(to, subject, text, page)
                log_activity(db, "trf_email", f"{ref} · {patient} · {label} email sent to {', '.join(to)}", user={"username": "System", "role": ""})
            except Exception as exc:
                db.rollback()
                log_activity(db, "trf_email", f"{ref} · {patient} · {label} email FAILED: {str(exc)[:200]}", user={"username": "System", "role": ""})
        finally:
            db.close()
    import threading
    threading.Thread(target=work, daemon=True).start()
    return "sending"

def _notify_trf_client(t: TrfSubmission, status: str) -> str:
    subject, text, page = _trf_email_text(t, status)
    return _send_trf_mail(t, status, subject, text, page)

@app.patch("/api/trf/{trf_id}")
def update_trf_status(trf_id: int, payload: KVValue, request: Request, db: Session = Depends(get_db)):
    user = _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t:
        raise HTTPException(404, "Not found")
    status = str((payload.value or {}).get("status", "")) if isinstance(payload.value, dict) else ""
    if status == "Received":  # old name of Approved
        status = "Approved"
    if status not in TRF_STATUSES:
        raise HTTPException(400, "Unknown status")
    note = str(payload.value.get("note") or "").strip()[:1000]
    if status == "Rejected" and not note:
        raise HTTPException(422, "Please give a reason for rejecting this TRF")
    changed = t.status != status
    t.status, t.status_by, t.status_at, t.status_note = status, user.get("username") or "", datetime.utcnow(), note
    db.commit()
    log_activity(db, "trf_status", f"{t.ref} · {t.patient_name} → {status}" + (f" · {note}" if note else ""), request=request)
    out = _trf_summary(t)
    out["emailStatus"] = _notify_trf_client(t, status) if changed and status in ("Approved", "Rejected") else ""
    return out

@app.patch("/api/trf/{trf_id}/case")
def link_trf_case(trf_id: int, payload: KVValue, request: Request, db: Session = Depends(get_db)):
    """Links a submitted TRF to a case, since the clinic-typed patient name has
    no reliable automatic match - a lab user confirms it. This is what lets the
    lab-PC sync script route the TRF's PDF into that case's folder."""
    _require_lab_user(request)
    t = db.get(TrfSubmission, trf_id)
    if not t:
        raise HTTPException(404, "Not found")
    case_code = str((payload.value or {}).get("caseCode", "")).strip() if isinstance(payload.value, dict) else ""
    t.case_code = case_code or None
    if case_code:
        _rekey_followup(db, f"trf:{t.ref}", case_code)
    db.commit()
    log_activity(db, "trf_link_case", f"{t.ref} → case {case_code or '(unlinked)'}", request=request)
    return _trf_summary(t)

# --- Clinical outcome follow-up ---
OUTCOME_STATUSES = ("Not transferred", "Transferred", "Implantation successful", "Implantation unsuccessful",
                    "Clinical pregnancy", "Miscarriage", "Live birth", "Outcome unknown")
# Retired statuses: "Ongoing pregnancy" is the same as "Clinical pregnancy"; "Transfer planned" is not yet transferred.
_OUTCOME_ALIASES = {"Ongoing pregnancy": "Clinical pregnancy", "Transfer planned": "Not transferred"}
_outcome_status = lambda v: _OUTCOME_ALIASES.get(v or "", v or "")
FOLLOWUP_STATES = ("", "awaiting", "completed", "not_applicable")
_PERIOD_MONTHS = {"Within 1 month": 1, "1–3 months": 3, "3–6 months": 6, "6–12 months": 12}

def _add_months(d, n):
    from datetime import date
    y, mo = divmod(d.month - 1 + n, 12)
    y, mo = d.year + y, mo + 1
    day = min(d.day, [31, 29 if y % 4 == 0 and (y % 100 or y % 400 == 0) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1])
    return date(y, mo, day)

def _age_from_trf(data: dict, at: datetime):
    dob = str(data.get("patientDob") or "")
    try:
        b = datetime.strptime(dob[:10], "%Y-%m-%d")
        return at.year - b.year - ((at.month, at.day) < (b.month, b.day))
    except ValueError:
        pass
    digits = "".join(ch for ch in str(data.get("consentAge") or "") if ch.isdigit())
    return int(digits) if digits and 14 <= int(digits) <= 70 else None

def _create_followup_from_trf(db: Session, t: TrfSubmission, owner: str = ""):
    """A submitted TRF that answered the follow-up consent question opens a follow-up record. Never fails the submission."""
    try:
        d = t.data or {}
        consent = d.get("followupConsent")
        if consent not in ("Yes", "No"):
            return
        key = f"trf:{t.ref}"
        if db.query(Followup.id).filter(Followup.case_key == key).first():
            return
        months = _PERIOD_MONTHS.get(d.get("followupExpected", ""), 3)
        due = _add_months(t.submitted_at.date(), months).isoformat()
        trf_month = t.submitted_at.strftime("%Y-%m")
        if _legacy_month(trf_month):
            consent = "Yes"  # pre-2027 TRFs: consent barrier does not apply
        db.add(Followup(
            case_key=key, source="trf", trf_ref=t.ref, patient=t.patient_name, clinic=t.clinic, region="",
            embryologist=d.get("embryologistName", ""), test=", ".join(d.get("tests", [])), month=trf_month,
            age=_age_from_trf(d, t.submitted_at), embryos=[{"label": e.get("label", ""), "result": ""} for e in d.get("embryos", []) if e.get("label")],
            consent=consent, contact_name=d.get("followupContact", ""), contact_detail=d.get("followupPhoneEmail", ""),
            expected_period=d.get("followupExpected", ""), due_date=due, state="not_applicable" if consent == "No" else "",
            updated_by="TRF", owner=owner))
        db.commit()
    except Exception as exc:
        db.rollback()
        print(f"Follow-up record for {t.ref} failed: {exc}")

FURTHER_TESTS = ("tera", "nips")
TEST_WHERE = ("", "Not done", "Anderson", "Other lab")

def _clean_further_tests(raw) -> dict:
    """TERA / NIPS done on an embryo after PGT-A: where it was done, the lab (if not Anderson), date, result and details."""
    out = {}
    if not isinstance(raw, dict):
        return out
    for k in FURTHER_TESTS:
        t = raw.get(k)
        if not isinstance(t, dict):
            continue
        where = str(t.get("where") or "")
        if where not in TEST_WHERE:
            where = ""
        date = str(t.get("date") or "").strip()[:10]
        item = {"where": where, "lab": str(t.get("lab") or "").strip()[:120] if where == "Other lab" else "",
                "date": date if len(date) == 10 else "", "biopsyTime": str(t.get("biopsyTime") or "").strip()[:5] if k == "tera" else "",
                "result": str(t.get("result") or "").strip()[:300], "note": str(t.get("note") or "").strip()[:1000]}
        if any(item.values()):
            out[k] = item
    return out

def _rekey_followup(db: Session, old: str, new: str):
    f = db.query(Followup).filter(Followup.case_key == old).first()
    if not f or db.query(Followup.id).filter(Followup.case_key == new).first():
        return
    f.case_key = new
    for o in db.query(EmbryoOutcome).filter(EmbryoOutcome.case_key == old).all():
        o.case_key = new

def _hist_out(h: OutcomeHistory) -> dict:
    return {"status": h.status, "previous": h.previous_status, "date": h.event_date, "note": h.note, "tests": h.tests or {}, "by": h.changed_by, "at": _iso_utc(h.changed_at)}

CONSENT_CUTOFF = "2027-01"  # months before this are auto-consented (no explicit patient consent required)

def _legacy_month(month: str | None) -> bool:
    """True when the case predates the consent requirement (before January 2027)."""
    return bool(month) and month < CONSENT_CUTOFF

def _fu_out(f: Followup, outs: list, hist: dict | None = None) -> dict:
    legacy = _legacy_month(f.month)
    consent = "Yes" if legacy else f.consent
    state = "" if legacy and f.state == "not_applicable" else (f.state or "")
    return {
        "caseKey": f.case_key, "source": f.source, "trfRef": f.trf_ref, "patient": f.patient, "clinic": f.clinic, "region": f.region,
        "embryologist": _emb_display(f.embryologist), "test": f.test, "month": f.month, "age": f.age, "embryos": f.embryos or [],
        "consent": consent, "contactName": f.contact_name, "contactDetail": f.contact_detail, "expectedPeriod": f.expected_period,
        "dueDate": f.due_date, "state": state, "note": f.note, "updatedBy": f.updated_by, "updatedAt": _iso_utc(f.updated_at),
        "createdAt": _iso_utc(f.created_at),
        "outcomes": [{"embryo": o.embryo_label, "status": _outcome_status(o.status), "date": o.event_date, "note": o.note, "tests": o.tests or {}, "by": o.updated_by, "at": _iso_utc(o.updated_at), "history": (hist or {}).get(o.embryo_label, [])} for o in outs],
    }

def _fu_view(user: dict, f: Followup, outs: list, hist: dict | None = None):
    """What this login may see of a follow-up. The client's embryologist sees everything of their own; Anderson's
    staff see only the embryos the client has agreed to share (share == "Yes"), and nothing if there are none."""
    out = _fu_out(f, outs, hist)
    if _is_external(user.get("role", "")):
        return out
    ok = {_norm_name(e.get("label")) for e in (f.embryos or []) if e.get("share") == "Yes"}
    if not ok:
        return None
    out["embryos"] = [e for e in out["embryos"] if _norm_name(e.get("label")) in ok]
    out["outcomes"] = [o for o in out["outcomes"] if _norm_name(o["embryo"]) in ok]
    return out

def _norm_name(v: str) -> str:
    return "".join(ch for ch in str(v or "").upper() if ch.isalnum())

def _client_sees(u, center: str = "", hospital: str = "", location: str = "") -> bool:
    """A client (fertility centre) login sees only rows of its own client, and of its own branch when it has one.
    Rows are mapped onto the master client list (app/clients.py); unresolvable rows fall back to brand-in-text.
    The user's client_name is itself resolved through the directory so that canonical display names
    (e.g. 'NOVA IVF FERTILITY CENTRE') match sheet spellings ('NOVA IVF FERTILITY') transparently."""
    u_name = u.client_name if u else ""
    if not u_name:
        return False
    # Resolve the user's registered client_name through the directory to get the canonical directory brand.
    u_res = resolve_client(u_name, "", "")
    effective_brand = _norm_name(u_res["brand"] if u_res else u_name)
    if not effective_brand:
        return False
    want_branch = _norm_name(u.client_branch)
    res = resolve_client(center, hospital, location)
    if res:
        if _norm_name(res["brand"]) != effective_brand:
            return False
        return not want_branch or bool(res["branch"] and _norm_name(res["branch"]["branch"]) == want_branch)
    # resolve_client found no match — fall back to word-token matching on the raw strings.
    # Tokenise into individual words (re.findall '[a-z0-9]+') so that "care" cannot match the
    # single token "healthcare", and "nova" cannot match "innovation".
    _tok = lambda s: set(re.findall(r'[a-z0-9]+', (s or "").lower()))
    brand_words = _tok(u_name)
    text_words = _tok(f"{center} {hospital}")
    if not brand_words or not brand_words <= text_words:
        return False
    if not want_branch:
        return True
    branch_words = _tok(u.client_branch)
    all_words = _tok(f"{center} {hospital} {location}")
    return bool(branch_words and branch_words <= all_words)

def _embryologist_sees(db: Session, user: dict, f: Followup) -> bool:
    """An external login sees only the follow-ups of their own embryos: TRFs they submitted, or patients whose
    Embryologist in the sheet is the name saved on their login (falls back to the username)."""
    if not _is_external(user.get("role", "")):
        return True
    uname = user.get("username") or ""
    if f.owner and f.owner == uname:
        return True
    u = _session_user(user)
    if u and u.client_name and _client_sees(u, f.clinic, "", f.region):
        return True
    mine = _canon_embryologist((u.embryologist_name if u and u.embryologist_name else uname))
    theirs = _canon_embryologist(f.embryologist)
    unmapped = not (u and (u.embryologist_name or u.client_name))
    if unmapped and mine and mine in _norm_name(f.clinic):
        return True
    return bool(mine and theirs and (mine == theirs or (unmapped and mine in theirs)))

# --- Embryos assigned to an embryologist (from the sample sheet) ---
# Same spelling-variant -> real-name map as EMBRYOLOGIST_ALIASES in frontend/app.js (keep the two in step).
_EMB_ALIASES = {'SINDHUJA': 'SINDHUJA N S', 'SINDHIYA': 'SINDHUJA N S', 'SINDHIYANS': 'SINDHUJA N S', 'SIADHUDA': 'SINDHUJA N S', 'DRNSSINDHUJA': 'SINDHUJA N S', 'SINOHUJANS': 'SINDHUJA N S', 'SINDHUJANS': 'SINDHUJA N S', 'CHITRAKAMBIR': 'CHITRA KAMBLE', 'SNEHAHALDARKAR': 'SNEHA HALDANKAR', 'SNEHAHALDAKAR': 'SNEHA HALDANKAR', 'HALDARKAR': 'SNEHA HALDANKAR', 'JAYARAMANR': 'JAYARAMAN', 'RJAYARAMAN': 'JAYARAMAN', 'RAJASHEKHARU': 'RAJASHEKAR U', 'RAJSHEKARU': 'RAJASHEKAR U', 'RAJASHEKAR': 'RAJASHEKAR U', 'RAJASHEKHAR': 'RAJASHEKAR U', 'RAJSHEKAR': 'RAJASHEKAR U', 'RAJSHEKHAR': 'RAJASHEKAR U', 'RAJASHEKHARV': 'RAJASHEKAR U', 'NISHANTHSINGH': 'NISHANTH SINGH', 'NISHNTHSINGH': 'NISHANTH SINGH', 'NISHANTH': 'NISHANTH SINGH', 'ARCHANAMANIKUE': 'ARCHANA MANIKERE', 'ARCHANAMANIKUR': 'ARCHANA MANIKERE', 'ARCHANAMARIKERE': 'ARCHANA MANIKERE', 'RAJPRIYAPANDIAN': 'RAJ PRIYA PANDIAN', 'RAJPRIYA': 'RAJ PRIYA PANDIAN', 'UDAYKIRAN': 'UDAY KIRAN', 'UDAYAKIRAN': 'UDAY KIRAN', 'UDHAYKIRAN': 'UDAY KIRAN', 'UADYAKIRAN': 'UDAY KIRAN', 'UDAYKIRAND': 'UDAY KIRAN', 'UDAYAKIRAND': 'UDAY KIRAN', 'TEJANISHUKLA': 'TEJASVI SHUKLA', 'TEJASISHUKLA': 'TEJASVI SHUKLA', 'TEJASSHUKLA': 'TEJASVI SHUKLA', 'TEJASWISHUKLA': 'TEJASVI SHUKLA', 'TEJASVISUKLA': 'TEJASVI SHUKLA', 'TEJASISURKCA': 'TEJASVI SHUKLA', 'VIDYALAKSHMIRBHAT': 'VIDYA LAKSHMI R BHAT', 'VIDHYALAKSHMIRBHAT': 'VIDYA LAKSHMI R BHAT', 'MADUSUDHAN': 'MADHUSUDHAN RAO', 'MADUSUDAN': 'MADHUSUDHAN RAO', 'MADUSUDANRAO': 'MADHUSUDHAN RAO', 'MADHUSUDHAN': 'MADHUSUDHAN RAO', 'MADHUSUDAN': 'MADHUSUDHAN RAO', 'MADHUSUDANRAO': 'MADHUSUDHAN RAO', 'MOHDABDAS': 'MOHD AQDAS', 'MOHDADDAS': 'MOHD AQDAS', 'MOHDABDOS': 'MOHD AQDAS'}
_MONTHS = {m: i + 1 for i, m in enumerate(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"])}
_sheet_cache: dict = {"at": 0.0, "rows": []}

def _canon_embryologist(raw: str) -> str:
    n = _norm_name(raw)
    return _norm_name(_EMB_ALIASES.get(n, raw))

def _emb_display(raw) -> str:
    """The embryologist's real name for display: a known misspelling is replaced by the correct name, anything else is kept."""
    raw = str(raw or "").strip()
    return _EMB_ALIASES.get(_norm_name(raw), raw)

def _sheet_rows(db: Session) -> list:
    if time.time() - _sheet_cache["at"] > 60:
        row = db.get(KVStore, "embryomatrix-imported-cases")
        _sheet_cache["rows"] = [r for r in ((row.value if row else None) or []) if isinstance(r, dict) and not r.get("_stale")]
        _sheet_cache["at"] = time.time()
    return _sheet_cache["rows"]

def _field(r: dict, *names):
    for n in names:
        for k, v in r.items():
            if (k == n or n in k) and v not in (None, ""):
                return str(v).strip()
    return ""

def _embryo_labels(raw: str) -> list:
    parts = [x.strip() for x in re.split(r"[,;/]+", str(raw or "")) if x.strip()]
    if not parts:
        return []
    out, prefix0 = [], re.match(r"^[^0-9]*", parts[0]).group(0)
    for part in parts:
        nums = re.findall(r"\d+", part)
        if not nums:
            out.append(part)
            continue
        prefix = re.match(r"^[^0-9]*", part).group(0) or prefix0
        out.extend(f"{prefix}{n}" for n in nums)
    return list(dict.fromkeys(out))

def _embryo_result(r: dict, label: str, gate: dict | None = None) -> str:
    tag = "".join(ch for ch in label.upper() if ch.isalnum())
    d = (r.get("_embryoResults") or {}).get(tag)
    if not d:
        return "No result"
    # A result from a file that needs approval stays hidden from the client until it is approved.
    if gate is not None and d.get("_fileId") in gate and f"{_clean_id(_field(r, 'patient name', 'patient'))}|{tag}" not in gate[d["_fileId"]]:
        return "No result"
    text_ = f"{d.get('conclusion', '')} {d.get('pgt result', '')}".lower()
    if str(d.get("qc", "")).upper() == "FAIL" or "inconclusive" in text_ or "no dna" in text_:
        return "Inconclusive"
    concl = str(d.get("conclusion", "")).lower()
    if "no copy number" in concl:
        return "Euploid"
    if "mosaic" in text_:
        return "Mosaic"
    if "abnormal" in text_ or "aneuploid" in text_:
        return "Aneuploid"
    if "normal" in text_ or "euploid" in text_:
        return "Euploid"
    return "No result"

def _month_of(tab: str) -> str:
    m = re.match(r"^\s*([A-Za-z]{3})[A-Za-z]*\s+(\d{4})", str(tab or ""))
    return f"{m.group(2)}-{_MONTHS[m.group(1).upper()]:02d}" if m and m.group(1).upper() in _MONTHS else ""

def _sync_sheet_followups(db: Session, emb_name: str, client_name: str = "", loose: bool = False, client_user=None):
    """Make sure every patient listed under this embryologist in the sample sheet has a follow-up record."""
    want, want_client = _norm_name(emb_name), _norm_name(client_name)
    if not want and not want_client:
        return
    cases: dict = {}
    gate = _approval_gate(db)
    for r in _sheet_rows(db):
        canon = _canon_embryologist(_field(r, "embryologist name", "embryologist"))
        by_name = bool(want) and (canon == want or (loose and want in canon))
        by_client = bool(want_client) and (_client_sees(client_user, _field(r, "center name", "client"), _field(r, "hospital clinic name"), _field(r, "location"))
                                           if client_user else want_client in _norm_name(_field(r, "center name", "hospital clinic name", "client")))
        if not (by_name or by_client):
            continue
        patient = _field(r, "patient name", "patient")
        cid = _field(r, "case id") or _field(r, "sample id", "sample no", "box number")
        if not patient or not cid or _norm_name(cid) in ("NA", "N", "NONE"):
            continue
        c = cases.setdefault((_norm_name(patient), _norm_name(cid)), {"key": cid, "patient": patient, "r": r, "embryos": {}})
        for lab in _embryo_labels(_field(r, "embryo name", "embryo id", "embryo")):
            c["embryos"].setdefault(lab, _embryo_result(r, lab, gate))
    if not cases:
        return
    # A sheet follow-up made while its results were waiting for approval shows "No result"; fill each one in
    # once approved. Only blank / "No result" entries are filled, so nothing the client typed is overwritten.
    by_key = {c["key"][:120]: c for c in cases.values()}
    refreshed = 0
    for f in db.query(Followup).filter(Followup.source == "sheet", Followup.case_key.in_(list(by_key))).all():
        fresh = by_key[f.case_key]["embryos"]
        emb = [dict(e) for e in (f.embryos or [])]
        hit = False
        for e in emb:
            v = fresh.get(e.get("label"))
            if v and v != "No result" and str(e.get("result") or "").strip() in ("", "No result"):
                e["result"] = v; hit = True
        if hit:
            f.embryos = emb; refreshed += 1
    if refreshed:
        db.commit()
    have = {k for (k,) in db.query(Followup.case_key).all()}
    due = datetime.utcnow().date().isoformat()  # needs filling in now
    added = 0
    for c in cases.values():
        ck = c["key"][:120]
        if ck in have or not c["embryos"]:
            continue
        have.add(ck)  # prevent duplicate inserts within the same sync batch
        r = c["r"]
        db.add(Followup(case_key=c["key"][:120], source="sheet", patient=c["patient"][:255], clinic=_field(r, "center name", "hospital clinic name", "client")[:255],
                        region=_field(r, "location", "region")[:120], embryologist=_emb_display(_field(r, "embryologist name", "embryologist") or emb_name)[:120], test=_field(r, "test name", "test")[:255],
                        month=_month_of(r.get("_importSource")), embryos=[{"label": k, "result": v} for k, v in c["embryos"].items()], consent="Yes",
                        due_date=due, updated_by="Sheet"))
        added += 1
    if added:
        db.commit()

@app.get("/api/followups")
def list_followups(request: Request, db: Session = Depends(get_db)):
    user = request.state.user or {}
    if _is_external(user.get("role", "")):
        u = _session_user(user)
        if u:
            try:
                if u.embryologist_name or u.client_name:
                    _sync_sheet_followups(db, u.embryologist_name or "", u.client_name or "", client_user=u)
                else:  # no explicit link: the login name is matched against the sheet's Embryologist and centre names
                    _sync_sheet_followups(db, u.username, u.username, loose=True)
            except Exception as exc:
                db.rollback()
                print(f"Sheet follow-up sync failed for {u.username}: {exc}")
    outs: dict[str, list] = {}
    for o in db.query(EmbryoOutcome).all():
        outs.setdefault(o.case_key, []).append(o)
    hist: dict[str, dict] = {}
    for h in db.query(OutcomeHistory).order_by(OutcomeHistory.id).all():
        hist.setdefault(h.case_key, {}).setdefault(h.embryo_label, []).append(_hist_out(h))
    rows = [f for f in db.query(Followup).order_by(Followup.updated_at.desc()).all() if _embryologist_sees(db, user, f)]
    items = [_fu_view(user, f, outs.get(f.case_key, []), hist.get(f.case_key)) for f in rows]
    return {"statuses": list(OUTCOME_STATUSES), "items": [i for i in items if i]}

# --- Embryo tracker: where each of a client's embryos is, until its report is sent ---
_STAGE_TEXT = {0: "Awaiting sample", 1: "Sample received", 2: "WGA done", 3: "Sequencing done - report being prepared", 4: "Report sent"}
_SEQ_ONLY_TESTS = re.compile(r"A\+M|PGTM|HLA")
_WGA_ONLY_TESTS = re.compile(r"EMBRYOSURE|VALIDATION")

def _embryo_stage(r: dict) -> int:
    """0 not received, 1 received, 2 WGA done, 3 sequenced, 4 report sent. Same rules as the stepper on the lab side."""
    has = lambda *n: bool(_field(r, *n))
    tests = re.sub(r"[^A-Z+]", "", str(_field(r, "test name", "test")).upper())
    src = str(r.get("_importSource") or "")
    done_on_seq = has("seq date") and (bool(_SEQ_ONLY_TESTS.search(tests)) or bool(re.search(r"mare?cs|not\s*reporting", src, re.I)))
    done_on_wga = has("wga done on") and bool(_WGA_ONLY_TESTS.search(tests))
    if has("date sample received") and has("wga done on") and ((has("seq date") and has("attune upload") and has("ngs report")) or done_on_seq or done_on_wga):
        return 4
    if has("date sample received") and has("wga done on") and (has("seq date") or done_on_seq or done_on_wga):
        return 3
    if has("date sample received") and has("wga done on"):
        return 2
    return 1 if has("date sample received") else 0

def _wga_kit_text(r: dict, label: str) -> str:
    """The kit of this embryo's WGA batch (kit, manufacturer, lot, expiry), else the sheet row's own kit column."""
    k = ((r.get("_wgaKit") or {}).get("".join(ch for ch in label.upper() if ch.isalnum())) or {})
    if k.get("name"):
        return " · ".join(x for x in (k["name"], k.get("manufacturer"), f"Lot {k['lot']}" if k.get("lot") else "", f"Exp {k['expiry']}" if k.get("expiry") else "") if x)
    return _field(r, "kit detail")

@app.get("/api/my-embryos")
def my_embryos(request: Request, db: Session = Depends(get_db)):
    """The signed-in client's embryos with where each one is (received, WGA, sequencing, report), its dates,
    test, sequencer, kit and storage, plus each embryo's result (Euploid / Aneuploid / Mosaic /
    Inconclusive). The result is approval-gated: it stays "No result" until the result file is approved."""
    user = request.state.user or {}
    if not _is_external(user.get("role", "")):
        raise HTTPException(403, "Only a client login has an embryo list")
    u = _session_user(user)
    if u and (u.embryologist_name or u.client_name):
        want, want_client, loose = _norm_name(u.embryologist_name or ""), _norm_name(u.client_name or ""), False
    else:
        want = want_client = _norm_name(user.get("username") or ""); loose = True
    if not want and not want_client:
        return {"items": []}
    gate = _approval_gate(db)  # a result from a file awaiting approval stays hidden until approved
    items = []
    for r in _sheet_rows(db):
        canon = _canon_embryologist(_field(r, "embryologist name", "embryologist"))
        by_name = bool(want) and (canon == want or (loose and want in canon))
        # A login linked to a client uses the master-list match; an unlinked login keeps the old username-in-centre-name match.
        by_client = bool(want_client) and (_client_sees(u, _field(r, "center name", "client"), _field(r, "hospital clinic name"), _field(r, "location"))
                                           if (u and u.client_name) else want_client in _norm_name(_field(r, "center name", "hospital clinic name", "client")))
        if not (by_name or by_client):
            continue
        if re.search(r"not\s*reporting", str(r.get("_importSource") or ""), re.I):
            continue
        patient = _field(r, "patient name", "patient")
        labels = _embryo_labels(_field(r, "embryo name", "embryo id", "embryo"))
        if not patient or not labels:
            continue
        stage = _embryo_stage(r)
        # "BOX-17 30-09-2026": the WGA storage box and the day it was stored
        sb = _field(r, "wga storage box")
        sm = re.search(r"\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}", sb)
        # internal transfer to another department, only when the sheet marks it transferred
        tr_on, tr_dept = "", ""
        if str(r.get("transferred") or "").strip().upper() == "YES" or _field(r, "transferred on"):
            tr_on, tr_dept = _field(r, "transferred on"), _field(r, "transferred department")
        case_id = _field(r, "case id") or _field(r, "sample id", "sample no")
        for lab in labels:
            items.append({"patient": patient, "embryo": lab, "result": _embryo_result(r, lab, gate),
                          "sampleId": _field(r, "sample id", "sample no"), "caseId": case_id, "test": _field(r, "test name", "test"),
                          "clinic": _field(r, "center name", "hospital clinic name", "client"), "sequencer": _field(r, "seq platform") if stage >= 3 else "",
                          "stage": stage, "status": _STAGE_TEXT[stage], "biopsy": _field(r, "date of biopsy"), "received": _field(r, "date sample received"),
                          "trfReceived": _field(r, "date trf received"), "wga": _field(r, "wga done on") if stage >= 2 else "",
                          "sequenced": _field(r, "seq date") if stage >= 3 else "", "reported": _field(r, "ngs report") if stage >= 4 else "",
                          "kit": _wga_kit_text(r, lab), "box": (sb[:sm.start()] if sm else sb).strip(" -"), "stored": sm.group(0) if sm else "",
                          "sampleBox": _field(r, "box number"), "transferredOn": tr_on, "transferredTo": tr_dept})
    items.sort(key=lambda i: (i["stage"] >= 4, i["stage"], i["patient"].upper(), i["embryo"]))
    return {"items": items}

# --- User management (admin / senior executive) ---

def _require_user_admin(request: Request):
    if (request.state.user or {}).get("role") not in USER_ADMIN_ROLES:
        raise HTTPException(403, "Only an admin or senior executive can manage users")

def _user_row(u: "userstore.UserView"):
    return {"username": u.username, "email": u.email or "", "role": u.role, "name": u.embryologist_name or "", "client": u.client_name or "", "branch": u.client_branch or "", "emp_id": u.anderson_emp_id or ""}

_EMAIL_RE = re.compile(r"^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$")

def _clean_email(raw, exclude_username: str = "") -> str | None:
    """Validate + normalise a login email. '' clears it. Emails are NOT required to be unique: a
    team or a client centre may share one mailbox. What must be unique is the (username, email)
    pair - enforced in create_user. exclude_username is accepted for call-site compatibility but
    no longer used."""
    email = str(raw or "").strip().lower()
    if not email:
        return None
    if not _EMAIL_RE.match(email):
        raise HTTPException(400, "Enter a valid email address")
    return email

def _check_role(role: str) -> str:
    role = str(role or "").strip()
    if role not in ALL_ROLES:
        raise HTTPException(400, "Role must be one of: " + ", ".join(ALL_ROLES))
    return role

def _staff_count(db: Session, excluding: str = "") -> int:
    return userstore.count_role(list(USER_ADMIN_ROLES), excluding)

# Canonical client display names confirmed by admin from the client name mapping review.
# When a new login is created with one of these names, _client_sees() resolves it through the
# directory to find the matching sheet rows transparently.
_CANONICAL_CLIENT_NAMES = [
    "9M FERTILITY BY ANKURA HOSPITAL",
    "A4 FERTILITY CENTRE",
    "AKRUTI IVF CENTRE & WOMENS HOSPITAL",
    "AKSHARA FERTILITY CENTRE",
    "ALTRUS HEALTHCARE",
    "AMMA IVF CENTRE",
    "ANGEL FERTILITY CLINIC",
    "ANU MY BABY HOSPITAL",
    "APOLLO FERTILITY CENTRE",
    "ARC INTERNATIONAL FERTILITY & RESEARCH CENTRE",
    "BEDI HOSPITAL IVF",
    "BHARATI FERTILITY CENTRE",
    "BIRTH RIGHT FERTILITY BY RAINBOW HOSPITAL",
    "CORION FERTILITY CLINIC",
    "DESTINY IVF AND WOMEN'S CARE",
    "DHARMADHIKARI'S SILVER LINING IVF",
    "DR PURVA SAHAKARIS HOSPITAL & IVF CENTRE",
    "DR. ARAVIND'S IVF",
    "DR.CHINMAY PATAKI S WOMEN HOSPITAL LLP - DOMBIVILI",
    "EMBRYONIC FERTILITY & IVF CENTRE",
    "FERTICARE IVF CENTRE",
    "FERTY 9 FERTILITY CENTER",
    "GARBHAGUDI IVF CENTRE",
    "ICCHAA FERTILITY",
    "KAMALESWARI FERTILITY",
    "MAA KAUVERY FERTILITY CENTRE",
    "MALAR FERTILITY AND RESEARCH CENTRE",
    "MEDICOVER FERTILITY CENTRE",
    "MEENAKSHI FERTILITY CENTRE",
    "MILANN FERTILITY CENTER",
    "MOTHERHOOD HOSPITAL FERTILITY & IVF",
    "NEWLIFE FERTILITY CENTRE",
    "NOVA IVF FERTILITY CENTRE",
    "PEARL SINGAPORE FERTILITY CENTRE",
    "PN IVF ACCESS PVT LTD",
    "PRASHANTH FERTILITY CENTRE",
    "PRATIKSHA WOMEN AND CHILD CARE",
    "PROGENESIS FERTILITY CENTER",
    "PUNE IVF CENTRE",
    "QUEENS TEST TUBE BABY CENTRE",
    "RHEA HEALTH CARE PVT LTD",
    "SANTASA FERTILITY & IVF",
    "SHOBHA NURSING HOME",
    "SHREE IVF CLINIC",
    "SIGNATURE IVF FERTILITY",
    "SODHI'S HEALTH CARE",
    "SREE SWAPNA FERTILITY CENTRE",
    "SRI CHAKRA FERTILITY CENTRE",
    "SUDHA FERTILITY CENTRE",
    "SUNSHINE FERTILITY & IVF CENTRE",
    "SURYA FERTILITY CLINIC",
    "THAAIMAI FERTILITY AND RESEARCH CENTRE",
    "THE BOON IVF AND FERTILITY CENTRE",
    "THE HIVE FERTILITY CENTRE",
    "VASANTHA FERTILITY CARE AND HOSPITAL",
    "VIJAYALAKSHMI MEDICAL CENTRE",
    "VIRUKSHAM FERTILITY CENTRE",
    "VRIKSH FERTILITY CENTRE",
    "WOMB CARE FERTILITY & RESEARCH CENTRE",
    "YAAMI FERTILITY AND IVF CENTER",
    "YELLOW FERTILITY CENTER",
    "ZIVAH FERTILITY CENTRE",
]

def _canonical_clients() -> list:
    """Returns canonical client names with their branches (resolved from the directory).
    Used for the new-login form dropdown so admins pick a standardised display name."""
    dir_map = {d["brand"]: d["branches"] for d in client_directory()}
    result = []
    for name in _CANONICAL_CLIENT_NAMES:
        res = resolve_client(name, "", "")
        branches = dir_map.get(res["brand"], []) if res else []
        result.append({"brand": name, "branches": branches})
    return result

# ---------------------------------------------------------------------------
# IT genetics integration (integration_client.py). All of this is inert until the integration is
# configured (INTEGRATION_ENABLED + INTEGRATION_TOKEN in backend/.env) - the user auto-push below
# no-ops, and the proxy routes answer 503. The live Google-Sheet flows are untouched. Auth token is
# still PENDING with IT; see integration_client.py's TOKEN note.
# ---------------------------------------------------------------------------

# CLIENT logins are owned by IT's integration: when it's configured, we create/update them THROUGH the
# API (insert_user / update_user), which writes into the SAME client_users PostgreSQL we read for login
# and lists - so we never write a client row directly (no double-write). TEAM logins always go straight
# to the DB (userstore -> MySQL) and are never sent to IT. While the integration is OFF, clients fall
# back to the direct DB path too, so nothing changes until it's switched on.
#
# PASSWORD: IT's API field is plaintext "password"; IT stores it in client_users.password_hash, which our
# login then verifies. IT's hashing MUST therefore match ours - VERIFY a client created via the API can
# actually log in before enabling the integration. (DELETE has no API endpoint yet, so client deletion
# still goes direct; ask IT for a delete_user keyed by id.)

def _on_it_client_db() -> bool:
    """True when our client store is a real database (IT's PostgreSQL via CLIENTS_DB_URL), rather than the
    local SQLite fallback. When True, IT's API writes the same table we read, so we read the row back and
    never write a local copy (that would be a double-write). When False (dev, or before IT wires the DB),
    we keep a local cache copy so reads work."""
    return userstore.clients_engine.dialect.name != "sqlite"


def _client_api_create(*, username, email, password, client_name, client_branch, embryologist_name, actor):
    """Create a CLIENT login through IT's integration (the source of truth, which writes IT's PostgreSQL).
    On IT's DB we read the new row back; on the local SQLite fallback we cache a copy so our reads (login
    resolution, the embryo view's clinic filter, the user list) work. Raises HTTPException on failure."""
    rec = integration_client.user_payload(
        username=username, email=email or "", password=password,
        client_name=client_name or "", client_branch=client_branch or "",
        embryologist_name=embryologist_name or "", role=userstore.CLIENT_ROLE, actor=actor)
    try:
        integration_client.insert_user(rec)
    except integration_client.IntegrationError as ex:
        raise HTTPException(502, f"Could not create the client through the integration service: {ex}")
    if _on_it_client_db():
        # Connected to IT's PostgreSQL: the API insert populated it; read it back (gives the real id).
        return userstore.find_by_credentials(username, email or "") or userstore.UserView(
            username=username, email=email, password_hash="", role=userstore.CLIENT_ROLE,
            client_name=client_name, client_branch=client_branch, embryologist_name=embryologist_name,
            store="client", id=None)
    # Local fallback: cache a copy (with the hashed password, so a local login also works if the
    # integration is ever turned off). Its local id is not IT's id - that's fine for reads.
    try:
        return userstore.create(username=username, email=email, password_hash=auth.hash_password(password),
                                role=userstore.CLIENT_ROLE, client_name=client_name,
                                client_branch=client_branch, embryologist_name=embryologist_name)
    except Exception:  # already cached, or any cache-write issue - don't fail the create IT already did
        return userstore.find_by_credentials(username, email or "") or userstore.UserView(
            username=username, email=email, password_hash="", role=userstore.CLIENT_ROLE,
            client_name=client_name, client_branch=client_branch, embryologist_name=embryologist_name,
            store="client", id=None)


def _client_api_update(u, *, new_email, new_password, client_name, client_branch, embryologist_name, actor):
    """Update a CLIENT login through IT's integration (source of truth), then mirror it to our read store.
    On IT's DB the API write updated the row we read; on the local fallback we update the cache copy.
    Only for a client that stays a client - a role change crossing the client/team line goes through
    userstore (it moves the row between databases)."""
    email = (new_email if new_email is not None else u.email) or ""
    rec = integration_client.user_payload(
        username=u.username, email=email, password=new_password or "",
        client_name=client_name or "", client_branch=client_branch or "",
        embryologist_name=embryologist_name or "", role=userstore.CLIENT_ROLE, actor=actor, user_id=u.id)
    try:
        integration_client.update_user(rec)
    except integration_client.IntegrationError as ex:
        raise HTTPException(502, f"Could not update the client through the integration service: {ex}")
    if not _on_it_client_db():
        # Keep the local cache copy in step.
        changes = {"email": email, "client_name": client_name, "client_branch": client_branch,
                   "embryologist_name": embryologist_name}
        if new_password:
            changes["password_hash"] = auth.hash_password(new_password)
        try:
            userstore.update(u.username, changes, u.email or "")
        except Exception:
            pass
    return userstore.find_by_credentials(u.username, email) or u


def _integration_call(fn, *args, **kwargs):
    """Run a client call for a proxy route, turning its states into HTTP: 503 when the integration is
    off (token pending), 502 when IT's service errors."""
    if not integration_client.configured():
        raise HTTPException(503, "Integration service is not enabled yet (pending IT auth token)")
    try:
        return fn(*args, **kwargs)
    except integration_client.IntegrationError as ex:
        raise HTTPException(502, str(ex))


@app.get("/api/integration/status")
def integration_status(request: Request):
    _require_user_admin(request)
    return {"enabled": settings.integration_enabled, "configured": integration_client.configured(),
            "base_url": settings.integration_base_url,
            "auth": ("static-token" if settings.integration_token.strip()
                     else "service-credentials" if (settings.integration_username and settings.integration_password)
                     else "none")}

@app.post("/api/integration/nipgs-samples")
def integration_nipgs_samples(request: Request):
    _require_lab_user(request)
    return _integration_call(integration_client.get_nipgs_sample_data)

@app.get("/api/integration/batches")
def integration_batches(request: Request):
    _require_lab_user(request)
    return _integration_call(integration_client.get_batches_data)

@app.get("/api/integration/sequence")
def integration_sequence(request: Request):
    _require_lab_user(request)
    return _integration_call(integration_client.get_sequence_data)

@app.post("/api/integration/samples/without-wga")
def integration_samples_without_wga(request: Request, payload: dict = None):
    _require_lab_user(request)
    user = request.state.user
    username = user.get("username") or ""
    email    = user.get("email") or ""
    client_name = str((payload or {}).get("client_name", ""))
    return _integration_call(integration_client.get_nipgs_sample_data_without_wga,
                             username, email, client_name)

@app.post("/api/integration/samples/without-sequence")
def integration_samples_without_sequence(request: Request, payload: dict = None):
    _require_lab_user(request)
    user = request.state.user
    username = user.get("username") or ""
    email    = user.get("email") or ""
    client_name = str((payload or {}).get("client_name", ""))
    return _integration_call(integration_client.get_nipgs_sample_data_without_sequence,
                             username, email, client_name)

@app.post("/api/integration/update-nipgs-sample")
def integration_update_nipgs_sample(payload: dict, request: Request):
    """Update follow-up / outcome fields on a NIPGS sample row.
    Body: { id (IT row PK), followup_contact, followup_phone_email, followup_state,
            followup_note, current_outcome, current_outcome_date, ... }
    last_updated_by and last_updated_at are injected from the logged-in user."""
    _require_lab_user(request)
    user = request.state.user
    data = dict(payload or {})
    if "id" not in data:
        raise HTTPException(400, "id (IT row primary key) is required to update a sample")
    data["last_updated_by"] = user.get("username") or ""
    from datetime import datetime as _dt
    data["last_updated_at"] = _dt.utcnow().strftime("%Y-%m-%d %H:%M:%S")
    return _integration_call(integration_client.update_nipgs_sample_data, data)

@app.post("/api/integration/add-batch")
def integration_add_batch(payload: dict, request: Request):
    """Console/test only: push one WGA batch row (add_batch_data). Body = the flat record."""
    _require_lab_user(request)
    return _integration_call(integration_client.add_batch_data, payload or {})

@app.post("/api/integration/add-sequence")
def integration_add_sequence(payload: dict, request: Request):
    """Console/test only: push one sequencing batch row (add_sequence_data). Body = the flat record."""
    _require_lab_user(request)
    return _integration_call(integration_client.add_sequence_data, payload or {})

@app.get("/api/integration/users")
def integration_users(request: Request):
    _require_user_admin(request)
    return _integration_call(integration_client.get_embryo_matrix_users_list)

@app.get("/api/integration/embryologists")
def integration_embryologists(request: Request, username: str = "", email: str = "", client_name: str = ""):
    _require_user_admin(request)
    return _integration_call(integration_client.get_embryologist_data, username, email, client_name)

@app.get("/api/embryologist-names")
def embryologist_names(request: Request):
    """Return sorted unique embryologist names from IT's PGS data, for the Add User autocomplete."""
    _require_user_admin(request)
    rows = _it_pgs_cached()
    seen: dict = {}
    for r in rows:
        name = (r.get("embryologist name") or "").strip()
        if name and name.lower() not in ("not assigned", "na", "n/a", ""):
            seen[name] = seen.get(name, 0) + 1
    names = sorted(seen.keys(), key=lambda n: (-seen[n], n))
    return {"names": names}

@app.get("/api/integration/file")
def integration_file(request: Request, file: str):
    _require_lab_user(request)
    body, ctype = _integration_call(integration_client.get_genetics_file_viewer, file)
    return Response(body, media_type=ctype or "application/pdf")

# IT-side auth passthrough (unauthenticated: this is the login flow itself). Inert until configured.
@app.post("/api/integration/login")
async def integration_login(request: Request):
    body = await request.json()
    return _integration_call(integration_client.login_user,
                             str(body.get("username", "")), str(body.get("email", "")), str(body.get("password", "")))

@app.post("/api/integration/verify-user")
async def integration_verify_user(request: Request):
    body = await request.json()
    return _integration_call(integration_client.verify_user,
                             str(body.get("username", "")), str(body.get("email", "")))

@app.post("/api/integration/verify-otp")
async def integration_verify_otp(request: Request):
    body = await request.json()
    return _integration_call(integration_client.verify_otp_user, str(body.get("username", "")),
                             str(body.get("email", "")), str(body.get("otp", "")), str(body.get("hash", "")))

@app.post("/api/integration/refresh-batch-cache")
def integration_refresh_batch_cache(request: Request):
    """Bust the in-memory WGA/SEQ + PGS cache so the next store read fetches fresh data from IT."""
    _require_lab_user(request)
    _it_batch_cache.clear()
    _it_pgs_cache.clear()
    return {"ok": True, "cleared": True}


def _client_view_from_rec(rec: dict) -> "userstore.UserView":
    """An IT client record (from get_embryo_matrix_users_list / get_embryologist_data) as a UserView.
    password_hash is empty (clients authenticate through IT, never a local password check)."""
    return userstore.UserView(
        username=str(rec.get("username") or ""), email=rec.get("email"),
        password_hash="", role=str(rec.get("role") or userstore.CLIENT_ROLE),
        client_name=rec.get("client_name"), client_branch=rec.get("client_branch"),
        embryologist_name=rec.get("embryologist_name"), store="client", id=rec.get("id"))


@app.get("/api/users")
def list_users(request: Request, db: Session = Depends(get_db)):
    _require_user_admin(request)
    # Read every login from our store: team (MySQL/SQLite) + clients (IT's PostgreSQL in production, or the
    # local cache in dev). Client writes still go through IT's API; this only reads.
    return {"roles": ALL_ROLES, "clients": client_directory(), "canonical_clients": _canonical_clients(),
            "users": [_user_row(u) for u in userstore.list_all()]}

@app.post("/api/users")
def create_user(payload: dict, request: Request, db: Session = Depends(get_db)):
    _require_user_admin(request)
    name = str(payload.get("username", "")).strip().lower()
    password = str(payload.get("password", ""))
    if not re.fullmatch(r"[a-z0-9._@-]{2,80}", name):
        raise HTTPException(400, "Username: 2-80 letters, digits or . _ @ -")
    if len(password) < 6:
        raise HTTPException(400, "Password must be at least 6 characters")
    role = _check_role(payload.get("role"))
    email = _clean_email(payload.get("email"))
    # A username is not unique on its own (two people may share one across different clients); the
    # (username, email) pair is what must be unique.
    if userstore.credentials_exist(name, email or ""):
        raise HTTPException(409, "That username + email combination already exists")
    client_name = str(payload.get("client", "")).strip()[:120] or None
    # Client details (center name/branch) only apply to a center login; embryologist logins use
    # embryologist_name instead. Drop client_name for all other roles.
    if not _is_external(role):
        client_name = None
    # Anderson employee ID: required for a staff (team) login, never for external logins.
    emp_raw = str(payload.get("anderson_emp_id", payload.get("emp_id", ""))).strip()
    anderson_emp_id = None
    if not _is_external(role):
        if not emp_raw:
            raise HTTPException(400, "Anderson employee ID is required for a staff login")
        if not emp_raw.isdigit():
            raise HTTPException(400, "Anderson employee ID must be a number")
        anderson_emp_id = int(emp_raw)
    emb_name = str(payload.get("name", "")).strip()[:120] or None
    branch = (str(payload.get("branch", "")).strip()[:120] or None) if client_name else None
    actor = (request.state.user or {}).get("username", "")
    if _is_external(role) and integration_client.configured():
        # Client logins are created THROUGH IT's integration (writes the same client_users PG); we never
        # write a client row directly. Team logins always go straight to the DB below.
        u = _client_api_create(username=name, email=email, password=password, client_name=client_name,
                               client_branch=branch, embryologist_name=emb_name, actor=actor)
    else:
        u = userstore.create(username=name, email=email, password_hash=auth.hash_password(password), role=role,
                             embryologist_name=emb_name, client_name=client_name, client_branch=branch,
                             anderson_emp_id=anderson_emp_id)
    log_activity(db, "user_manage", f"Added user {name} as {role}", request=request)
    return _user_row(u)

@app.patch("/api/users/{username}")
def update_user(username: str, payload: dict, request: Request, db: Session = Depends(get_db), for_email: str = ""):
    _require_user_admin(request)
    # A username can be shared, so the exact login is pinned by its current email (for_email).
    u = userstore.find_by_credentials(username, for_email)
    if not u:
        raise HTTPException(404, "No such user")
    changes: dict = {}
    notes = []
    if "role" in payload and payload["role"] != u.role:
        role = _check_role(payload["role"])
        if u.role in USER_ADMIN_ROLES and role not in USER_ADMIN_ROLES and _staff_count(db, u.username) == 0:
            raise HTTPException(400, "At least one admin or senior executive must remain")
        changes["role"] = role; notes.append(f"role {u.role} → {role}")
        # Leaving an external role drops client linkage; entering one lets the fields below apply.
        if not _is_external(role):
            changes["client_name"] = None; changes["client_branch"] = None
    if payload.get("password"):
        if len(str(payload["password"])) < 6:
            raise HTTPException(400, "Password must be at least 6 characters")
        changes["password_hash"] = auth.hash_password(str(payload["password"])); notes.append("password reset")
    if "email" in payload:
        new_email = _clean_email(payload["email"], exclude_username=u.username)
        if new_email != u.email:
            notes.append("email updated")
        changes["email"] = new_email
    if "name" in payload:
        changes["embryologist_name"] = str(payload["name"]).strip()[:120] or None
    # Client name/branch only apply when the account is (or is becoming) an external login.
    becomes_client = _is_external(changes.get("role", u.role))
    if "client" in payload and becomes_client:
        changes["client_name"] = str(payload["client"]).strip()[:120] or None
    if ("branch" in payload or "client" in payload) and becomes_client:
        cn = changes.get("client_name", u.client_name)
        changes["client_branch"] = (str(payload.get("branch", "")).strip()[:120] or None) if cn else None
    actor = (request.state.user or {}).get("username", "")
    if u.is_client and _is_external(changes.get("role", u.role)) and integration_client.configured():
        # External login staying external -> update THROUGH IT's integration (same client_users PG). A role
        # change that crosses the external/team line falls through to userstore.update, which moves the row.
        u = _client_api_update(
            u, new_email=changes.get("email", None), new_password=str(payload.get("password", "")),
            client_name=changes.get("client_name", u.client_name),
            client_branch=changes.get("client_branch", u.client_branch),
            embryologist_name=changes.get("embryologist_name", u.embryologist_name), actor=actor)
    else:
        u = userstore.update(u.username, changes, u.email or "")
    log_activity(db, "user_manage", f"Changed user {u.username}: " + (", ".join(notes) or "details"), request=request)
    return _user_row(u)

@app.delete("/api/users/{username}")
def delete_user(username: str, request: Request, db: Session = Depends(get_db), for_email: str = ""):
    _require_user_admin(request)
    name = username.strip().lower()
    u = userstore.find_by_credentials(name, for_email)
    if not u:
        raise HTTPException(404, "No such user")
    me = request.state.user or {}
    if u.username == (me.get("username") or "") and (u.email or "") == (me.get("email") or ""):
        raise HTTPException(400, "You cannot remove your own login")
    if u.role in USER_ADMIN_ROLES and _staff_count(db, name) == 0:
        raise HTTPException(400, "At least one admin or senior executive must remain")
    userstore.delete(u.username, u.email or "")
    log_activity(db, "user_manage", f"Removed user {name}", request=request)
    return {"ok": True}

@app.get("/api/client-audit")
def client_assignment_audit(request: Request, db: Session = Depends(get_db)):
    """Zero-tolerance audit: every sheet row must map to exactly one registered client.
    Returns unclaimed rows (no client can see them) and multi-claimed rows (privacy risk)."""
    _require_user_admin(request)
    client_users = userstore.clients_with_name()
    rows = list(_sheet_rows(db))

    unclaimed: dict[str, dict] = {}   # center → {count, locations, sample_patients}
    multi_claimed: list[dict] = []

    for r in rows:
        center = _field(r, "center name", "client") or ""
        hospital = _field(r, "hospital clinic name") or ""
        location = _field(r, "location") or ""
        patient = _field(r, "patient name", "patient") or ""
        owners = [u.username for u in client_users if _client_sees(u, center, hospital, location)]
        if len(owners) == 0:
            key = center or hospital or "(unknown)"
            if key not in unclaimed:
                unclaimed[key] = {"center": key, "count": 0, "locations": set(), "sample_patients": []}
            unclaimed[key]["count"] += 1
            if location:
                unclaimed[key]["locations"].add(location)
            if len(unclaimed[key]["sample_patients"]) < 3:
                unclaimed[key]["sample_patients"].append(patient)
        elif len(owners) > 1:
            multi_claimed.append({"center": center, "patient": patient, "location": location, "owners": owners})

    total = len(rows)
    unclaimed_count = sum(v["count"] for v in unclaimed.values())
    unclaimed_list = sorted(
        [{"center": v["center"], "count": v["count"],
          "locations": sorted(v["locations"]), "sample_patients": v["sample_patients"]}
         for v in unclaimed.values()],
        key=lambda x: -x["count"]
    )
    return {
        "total_rows": total,
        "claimed": total - unclaimed_count - len(multi_claimed),
        "unclaimed": unclaimed_count,
        "multi_claimed": len(multi_claimed),
        "unclaimed_centers": unclaimed_list,
        "multi_claimed_rows": multi_claimed[:50],
        "registered_clients": [{"username": u.username, "brand": u.client_name, "branch": u.client_branch} for u in client_users],
    }

@app.get("/api/embryologist-links")
def embryologist_links(request: Request, db: Session = Depends(get_db)):
    """Which sheet embryologist name each embryologist login sees the embryos of."""
    return [{"username": u.username, "email": u.email or "", "name": u.embryologist_name or "", "client": u.client_name or ""} for u in userstore.list_embryologists()]

@app.post("/api/embryologist-links")
def set_embryologist_link(payload: dict, request: Request, db: Session = Depends(get_db)):
    name = str(payload.get("username", "")).strip().lower()
    email = str(payload.get("email", "")).strip()
    u = userstore.find_by_credentials(name, email) if email else userstore.find_by_username(name)
    if not u or not u.is_client:
        raise HTTPException(404, "No such embryologist login")
    client_name = str(payload.get("client", "")).strip()[:120] or None
    u = userstore.update(u.username, {
        "embryologist_name": str(payload.get("name", "")).strip()[:120] or None,
        "client_name": client_name,
        "client_branch": (str(payload.get("branch", "")).strip()[:120] or None) if client_name else None,
    }, u.email or "")
    log_activity(db, "followup_save", f"Login {u.username} linked to embryologist '{u.embryologist_name or '—'}' / centre '{u.client_name or '—'}'", request=request)
    return {"username": u.username, "name": u.embryologist_name or "", "client": u.client_name or ""}

@app.post("/api/followups/bulk")
def bulk_followups(payload: dict, request: Request, db: Session = Depends(get_db)):
    """Team lead / admin: start follow-ups for many patients at once (e.g. every patient of one embryologist)."""
    user = request.state.user or {}
    s = lambda v, n=255: str(v or "").strip()[:n]
    made = skipped = 0
    for it in (payload.get("items") or [])[:2000]:
        if not isinstance(it, dict):
            continue
        key = s(it.get("caseKey"), 120)
        if not key or db.query(Followup.id).filter(Followup.case_key == key).first():
            skipped += 1
            continue
        d = it.get("followup") or {}
        emb = [{"label": s(e.get("label"), 80), "result": s(e.get("result"), 40)} for e in (d.get("embryos") or [])[:80] if isinstance(e, dict) and s(e.get("label"), 80)]
        due = s(d.get("dueDate"), 10)
        db.add(Followup(case_key=key, source="manual", patient=s(d.get("patient")), clinic=s(d.get("clinic")), region=s(d.get("region"), 120),
                        embryologist=s(d.get("embryologist"), 120), test=s(d.get("test")), month=s(d.get("month"), 20), embryos=emb,
                        consent="Yes", due_date=due if len(due) == 10 else None, updated_by=user.get("username") or ""))
        made += 1
    db.commit()
    log_activity(db, "followup_save", f"Started {made} follow-up(s) from the sheet ({skipped} already existed)", request=request)
    return {"created": made, "skipped": skipped}

def _sync_followup_to_it(case_key: str, f, outs: list, username: str) -> None:
    """Best-effort: push follow-up contact/state/outcome/visibility fields to IT's
    update_nipgs_sample_data for every embryo row in this case. Silently skips if
    integration is not configured or no matching IT rows are found. Never raises."""
    if not integration_client.configured():
        return
    rows = _it_pgs_cached()
    matching = [r for r in rows if (r.get("sample id") or "") == case_key]
    if not matching:
        return
    # Build outcome map: normalised embryo name → EmbryoOutcome row
    out_map = {(o.embryo_label or "").strip().lower(): o for o in outs}
    # Build share map: normalised embryo label → "Yes"/"No" from local embryo list
    share_map = {_norm_name((e.get("label") or "")): e.get("share", "") for e in (f.embryos or [])}
    now = datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S")
    for row in matching:
        it_id = row.get("_it_id")
        if not it_id:
            continue
        emb_name = (row.get("embryo name") or "").strip().lower()
        o = out_map.get(emb_name)
        share = share_map.get(_norm_name(row.get("embryo name") or ""), "")
        try:
            integration_client.update_nipgs_sample_data({
                "id":                   it_id,
                "followup_contact":     f.contact_name or "",
                "followup_phone_email": f.contact_detail or "",
                "followup_state":       f.state or "",
                "followup_note":        f.note or "",
                "followup_updated_at":  now,
                "current_outcome":      (o.status if o else "") or "",
                "current_outcome_date": (o.event_date if o else "") or "",
                "team_visibility":      share,
                "last_updated_by":      username,
                "last_updated_at":      now,
            })
        except Exception:
            logging.getLogger(__name__).exception("IT followup sync failed for _it_id=%s case=%s", it_id, case_key)


@app.post("/api/followups/save")
def save_followup(payload: dict, request: Request, db: Session = Depends(get_db)):
    """Create or update one follow-up record and its per-embryo outcomes in one call. An embryologist may only update
    records that already exist (they come from submitted TRFs or are started by a team lead / admin)."""
    user = request.state.user or {}
    s = lambda v, n=255: str(v or "").strip()[:n]
    key = s(payload.get("caseKey"), 120)
    if not key:
        raise HTTPException(422, "caseKey is required")
    f = db.query(Followup).filter(Followup.case_key == key).first()
    if f and not _embryologist_sees(db, user, f):
        raise HTTPException(403, "This follow-up belongs to another embryologist")
    is_client = _is_external(user.get("role", ""))
    existed = bool(f)
    shared_labels = {_norm_name(e.get("label")) for e in ((f.embryos if f else None) or []) if e.get("share") == "Yes"}
    if f and not is_client and not shared_labels:
        raise HTTPException(404, "No follow-up shared by the client for this case")
    if not f:
        if is_client:
            raise HTTPException(403, "Only a team lead or admin can start a follow-up")
        f = Followup(case_key=key, source="manual")
        db.add(f)
    meta = payload.get("followup") or {}
    for attr, k, n in (("patient", "patient", 255), ("clinic", "clinic", 255), ("region", "region", 120), ("embryologist", "embryologist", 120),
                       ("test", "test", 255), ("month", "month", 20), ("contact_name", "contactName", 255), ("contact_detail", "contactDetail", 255),
                       ("expected_period", "expectedPeriod", 60)):
        if k in meta:
            setattr(f, attr, s(meta[k], n))
    if "consent" in meta and meta["consent"] in ("Yes", "No"):
        f.consent = meta["consent"]
    if "age" in meta:
        try:
            a = int(meta["age"]); f.age = a if 10 <= a <= 80 else None
        except (TypeError, ValueError):
            f.age = None
    if "embryos" in meta and isinstance(meta["embryos"], list) and (is_client or not existed):
        old_share = {_norm_name(e.get("label")): e.get("share", "") for e in (f.embryos or [])}
        f.embryos = [{"label": s(e.get("label"), 80), "result": s(e.get("result"), 40), "share": old_share.get(_norm_name(s(e.get("label"), 80)), "")}
                     for e in meta["embryos"][:80] if isinstance(e, dict) and s(e.get("label"), 80)]
    # Per-embryo consent for Anderson to see the follow-up: only the client's own login can change it.
    if is_client and isinstance(payload.get("share"), dict):
        want = {_norm_name(k): v for k, v in payload["share"].items() if v in ("Yes", "No")}
        f.embryos = [{**e, "share": want.get(_norm_name(e.get("label")), e.get("share", ""))} for e in (f.embryos or [])]
        shared_labels = {_norm_name(e.get("label")) for e in f.embryos if e.get("share") == "Yes"}
        log_activity(db, "followup_save", f"{f.patient or key} · sharing with Anderson: " + ", ".join(f"{k} {v}" for k, v in payload["share"].items() if v in ("Yes", "No")), request=request)
    if "dueDate" in meta:
        d = s(meta["dueDate"], 10)
        f.due_date = d if len(d) == 10 else None
    if "state" in meta:
        if meta["state"] not in FOLLOWUP_STATES:
            raise HTTPException(422, "Unknown state")
        f.state = meta["state"]
    if "note" in meta:
        f.note = s(meta["note"], 2000)
    f.updated_at, f.updated_by = datetime.utcnow(), user.get("username") or ""
    changes = []
    for o in payload.get("outcomes") or []:
        if not isinstance(o, dict):
            continue
        label, status = s(o.get("embryo"), 80), _outcome_status(s(o.get("status"), 40))
        if not label or (status and status not in OUTCOME_STATUSES):
            continue
        if not is_client and existed and _norm_name(label) not in shared_labels:
            continue  # Anderson's staff cannot touch an embryo the client has not shared
        row = db.query(EmbryoOutcome).filter(EmbryoOutcome.case_key == key, EmbryoOutcome.embryo_label == label).first()
        date = s(o.get("date"), 10)
        date = date if len(date) == 10 else None
        tests = _clean_further_tests(o.get("tests"))
        if not status and not tests and not row:
            continue
        if not row:
            row = EmbryoOutcome(case_key=key, embryo_label=label); db.add(row)
        new_note = s(o.get("note"), 1000)
        new_tests = tests if "tests" in o else (row.tests or {})
        prev = (row.status or "", row.event_date or None, row.note or "", row.tests or {})
        if row.status != status:
            changes.append(f"{label}: {row.status or '—'} → {status or '—'}")
        if prev != (status, date, new_note, new_tests):
            db.add(OutcomeHistory(case_key=key, embryo_label=label, status=status, previous_status=prev[0], event_date=date, note=new_note,
                                  tests=new_tests, changed_by=user.get("username") or ""))
        row.status, row.event_date, row.note = status, date, new_note
        if "tests" in o:
            row.tests = tests
        row.updated_at, row.updated_by = datetime.utcnow(), user.get("username") or ""
    db.commit()
    log_activity(db, "followup_save", f"{f.patient or key} · " + ("; ".join(changes) if changes else (f.state or "details updated")), request=request)
    outs = db.query(EmbryoOutcome).filter(EmbryoOutcome.case_key == key).all()
    _sync_followup_to_it(key, f, outs, user.get("username") or "")
    hist: dict = {}
    for h in db.query(OutcomeHistory).filter(OutcomeHistory.case_key == key).order_by(OutcomeHistory.id).all():
        hist.setdefault(h.embryo_label, []).append(_hist_out(h))
    return _fu_view(user, f, outs, hist) or {**_fu_out(f, [], {}), "embryos": [], "outcomes": []}

@app.get("/api/trf-files")
def list_trf_files_for_sync(since_id: int = 0, db: Session = Depends(get_db)):
    """For the lab-PC sync script: submitted TRFs that have a generated PDF,
    plus enough to route it - the linked case (if any) and that case's
    assigned run. No Aadhaar/DOB/address fields here, unlike /api/trf."""
    q = db.query(TrfSubmission).filter(TrfSubmission.pdf_file_path.isnot(None))
    if since_id:
        q = q.filter(TrfSubmission.id > since_id)
    rows = q.order_by(TrfSubmission.id).all()
    case_codes = {r.case_code for r in rows if r.case_code}
    run_by_case = dict(
        db.query(CaseRunAssignment.case_code, CaseRunAssignment.run_id)
        .filter(CaseRunAssignment.case_code.in_(case_codes)).all()
    ) if case_codes else {}
    pl = Placement(db)
    def trf_path(r):
        if r.case_code:
            return f"{pl.case_folder(r.case_code)}/TRF.pdf"
        return f"TRFS/{_safe_name(f'{r.ref}_{r.patient_name}')}.pdf"
    return [{
        "id": r.id, "ref": r.ref, "patient": r.patient_name, "caseCode": r.case_code,
        "runId": run_by_case.get(r.case_code) if r.case_code else None,
        "url": f"/uploads/{r.pdf_file_path}", "relPath": trf_path(r),
    } for r in rows]

@app.get("/api/sample-trf-files")
def list_sample_trf_files_for_sync(db: Session = Depends(get_db)):
    """For the lab-PC sync script: TRFs attached in Add sample, filed with the other TRFs under the sample ID and patient name."""
    out, seen = [], {}
    for r in db.query(SampleTrf).order_by(SampleTrf.id).all():
        seen[r.sample_id] = n = seen.get(r.sample_id, 0) + 1  # a second file for the same sample gets _2, _3...
        base = _safe_name(f"{r.sample_id}_{r.patient_name}")
        out.append({"id": r.id, "ref": r.sample_id, "patient": r.patient_name, "url": f"/uploads/{r.file_path}",
                    "relPath": f"TRFS/{base}{'' if n == 1 else f'_{n}'}.{r.filename.rsplit('.', 1)[-1]}"})
    return out

# --- Live Google Sheets sync: pulls case/sample rows into the same store the UI reads ---

_SYNC_COOLDOWN_SECONDS = 60
_last_manual_sync = 0.0

@app.post("/api/sync-sheet")
def sync_sheet_now(request: Request, db: Session = Depends(get_db), force: bool = False):
    if not settings.sheet_enabled:
        # Sheet is cut (API-only mode): report a clean, error-free status so no "sync error" banner shows.
        return {"errors": 0, "changed": False, "disabled": True, "sources": 0}
    sources = parse_sources(settings.sheet_sources)
    if not sources:
        raise HTTPException(400, "No sheet sources configured")
    # Every page load asks for a sync; if one ran moments ago, reuse it instead of
    # re-fetching every workbook (several viewers opening at once would stack up).
    # force=true (user clicking "Refresh") always runs a fresh fetch regardless of cooldown.
    global _last_manual_sync
    last = db.get(KVStore, "embryomatrix-sheet-sync-status")
    if not force and last and last.value and time.time() - _last_manual_sync < _SYNC_COOLDOWN_SECONDS:
        return {**last.value, "changed": False, "cached": True}
    _last_manual_sync = time.time()
    result = sync_sources(db, sources)
    return result

@app.post("/api/log-export")
def log_export(payload: KVValue, request: Request, db: Session = Depends(get_db)):
    name = str((payload.value or {}).get("file", ""))[:200] if isinstance(payload.value, dict) else ""
    log_activity(db, "export", name or "Data export", request=request)
    return {"ok": True}

@app.get("/api/sync-sheet/status")
def sync_sheet_status(db: Session = Depends(get_db)):
    row = db.get(KVStore, "embryomatrix-sheet-sync-status")
    return row.value if row else {"lastSyncedAt": None}

async def _background_sheet_sync():
    while True:
        await asyncio.sleep(settings.sheet_sync_minutes * 60)
        sources = parse_sources(settings.sheet_sources)
        if not sources:
            continue
        db = SessionLocal()
        try:
            await asyncio.to_thread(sync_sources, db, sources)
        except Exception:
            pass
        finally:
            db.close()

_background_tasks: set = set()  # keep a reference so the sync task is not garbage-collected

@app.on_event("startup")
async def _startup_sheet_sync():
    if not settings.sheet_enabled:
        return  # Google Sheet cut (API-only mode) - no background sync.
    sources = parse_sources(settings.sheet_sources)
    if not sources:
        return
    # Run the first sync in the background: awaiting it here held up startup, so the
    # server answered nothing (the tunnel showed 502) until every workbook was fetched.
    async def first_then_periodic():
        db = SessionLocal()
        try:
            await asyncio.to_thread(sync_sources, db, sources)
        except Exception:
            pass
        finally:
            db.close()
        await _background_sheet_sync()
    _background_tasks.add(asyncio.create_task(first_then_periodic()))

@app.on_event("startup")
async def _startup_log_retention():
    """Prune the app's activity_log on startup and then once a day, keeping only the configured
    retention window so the table can't overflow. Independent of sheet sync, and limited to this
    app's own table."""
    if settings.activity_log_retention_days <= 0:
        return
    async def prune_loop():
        while True:
            db = SessionLocal()
            try:
                await asyncio.to_thread(_prune_activity_log, db)
            except Exception:
                pass
            finally:
                db.close()
            await asyncio.sleep(24 * 3600)
    _background_tasks.add(asyncio.create_task(prune_loop()))
