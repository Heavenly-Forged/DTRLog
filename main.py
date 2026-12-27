import json
import os
import re
from fastapi import FastAPI, Depends, Request, HTTPException, status
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import create_engine, Column, Integer, String, Float, Text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import declarative_base, sessionmaker, Session
from pydantic import BaseModel, Field
from typing import Annotated, Literal, Optional
from authlib.integrations.starlette_client import OAuth
from starlette.middleware.gzip import GZipMiddleware
from starlette.middleware.sessions import SessionMiddleware

# --- DATABASE SETUP ---
DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./local_test.db") 
if DATABASE_URL.startswith("postgres://"):
    DATABASE_URL = DATABASE_URL.replace("postgres://", "postgresql://", 1)

GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET = os.getenv("GOOGLE_CLIENT_SECRET", "")
SECRET_KEY = os.getenv("SECRET_KEY", "super-secret-session-key")

# Neon closes idle connections, so check a pooled connection before using it.
engine = create_engine(DATABASE_URL, pool_pre_ping=True, pool_recycle=280)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

# --- DATABASE MODELS ---
class LogEntry(Base):
    __tablename__ = "dtr_logs_v4" 
    id = Column(Integer, primary_key=True, index=True)
    user_email = Column(String, index=True) 
    week_label = Column(String, index=True)
    date = Column(String, index=True)
    time_in = Column(String)
    time_out = Column(String)
    lunch_hours = Column(Float, default=0.0)
    hours = Column(Float)

class UserProfile(Base):
    __tablename__ = "user_profiles_v1"
    email = Column(String, primary_key=True, index=True)
    name = Column(String)
    title = Column(String)
    shift_start = Column(String, default="07:30 AM")
    shift_end = Column(String, default="06:30 PM")
    target_hours = Column(Float, default=0.0)
    logo_data = Column(String, nullable=True)

class UserSetting(Base):
    """One row per setting, so two devices saving different settings never clash."""
    __tablename__ = "user_settings_v1"
    user_email = Column(String, primary_key=True)
    key = Column(String, primary_key=True)
    value = Column(Text, nullable=False)  # JSON

Base.metadata.create_all(bind=engine)

# --- APP INITIALIZATION ---
app = FastAPI()
app.add_middleware(SessionMiddleware, secret_key=SECRET_KEY)
app.add_middleware(GZipMiddleware, minimum_size=1000)

class CachedStaticFiles(StaticFiles):
    """Versioned URLs (?v=...) are cached for a year; anything else is revalidated."""
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            versioned = b"v=" in scope.get("query_string", b"")
            response.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable" if versioned else "no-cache"
            )
        return response

app.mount("/static", CachedStaticFiles(directory="static"), name="static")

def render_page(path: str) -> HTMLResponse:
    """Serve a page, stamping each `?v=auto` asset with its modified time."""
    def stamp(match):
        try:
            return f"/{match[1]}?v={int(os.stat(match[1]).st_mtime)}"
        except OSError:
            return f"/{match[1]}"
    with open(path, encoding="utf-8") as f:
        html = re.sub(r"/(static/[\w./-]+)\?v=auto", stamp, f.read())
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})

oauth = OAuth()
oauth.register(
    name='google',
    client_id=GOOGLE_CLIENT_ID,
    client_secret=GOOGLE_CLIENT_SECRET,
    server_metadata_url='https://accounts.google.com/.well-known/openid-configuration',
    client_kwargs={'scope': 'openid email profile'},
)

def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()

def get_current_user(request: Request):
    user = request.session.get('user')
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorized")
    return user

# --- PYDANTIC SCHEMAS ---
class LogCreate(BaseModel):
    week_label: str
    date: str
    time_in: str
    time_out: str
    lunch_hours: float
    hours: float

class LogBatch(BaseModel):
    logs: list[LogCreate] = Field(min_length=1, max_length=62)

class LogIds(BaseModel):
    ids: list[int] = Field(max_length=1000)

class ProfileUpdate(BaseModel):
    """Only the fields that are sent get changed. An explicit null logo removes it."""
    name: Optional[str] = None
    title: Optional[str] = None
    shift_start: Optional[str] = None
    shift_end: Optional[str] = None
    target_hours: Optional[float] = None
    logo_data: Optional[str] = Field(default=None, max_length=8_000_000)

class Holiday(BaseModel):
    date: str
    name: str

class WeekOverride(BaseModel):
    start: str
    end: str
    lunch: float

ShortText = Annotated[str, Field(max_length=200)]

class SettingsUpdate(BaseModel):
    """Only the settings that are sent get changed."""
    work_days: Optional[list[Annotated[int, Field(ge=0, le=6)]]] = Field(default=None, min_length=1)
    custom_holidays: Optional[list[Holiday]] = None
    whole_hours: Optional[bool] = None
    archived_weeks: Optional[list[str]] = None
    week_overrides: Optional[dict[str, WeekOverride]] = None
    grace_period: Optional[int] = Field(default=None, ge=0, le=240)
    company_name: Optional[ShortText] = None
    supervisor_name: Optional[ShortText] = None
    supervisor_title: Optional[ShortText] = None
    paper_size: Optional[Literal["a4", "letter", "long", "legal", "a5"]] = None
    orientation: Optional[Literal["portrait", "landscape"]] = None
    weeks_per_page: Optional[int] = Field(default=None, ge=0, le=6)  # 0 = fit automatically
    signatures: Optional[Literal["week", "page"]] = None
    sort_desc: Optional[bool] = None
    theme: Optional[Literal["dark", "light"]] = None

# --- AUTH ROUTES ---
@app.get("/")
def read_root(request: Request):
    user = request.session.get('user')
    if not user:
        return render_page("static/landing.html")
    return render_page("static/dashboard.html")

@app.get('/login')
async def login(request: Request):
    redirect_uri = request.url_for('auth')
    return await oauth.google.authorize_redirect(request, redirect_uri)

@app.get('/auth/callback')
async def auth(request: Request):
    token = await oauth.google.authorize_access_token(request)
    request.session['user'] = token.get('userinfo')
    return RedirectResponse(url='/')

@app.get('/logout')
def logout(request: Request):
    request.session.pop('user', None)
    return RedirectResponse(url='/')

@app.get("/api/user")
def get_user(request: Request):
    return get_current_user(request)

# --- PROFILE & SETTINGS SYNC ROUTES ---
def profile_dict(user, db: Session):
    """The profile without the logo image, which can be large and is only needed for exports."""
    row = db.query(
        UserProfile.name, UserProfile.title, UserProfile.shift_start, UserProfile.shift_end,
        UserProfile.target_hours, UserProfile.logo_data.isnot(None).label("has_logo"),
    ).filter(UserProfile.email == user['email']).first()
    data = dict(row._mapping) if row else {}
    return {
        "name": data.get("name") or user.get('name', ''),
        "title": data.get("title") or "Project Manager",
        "shift_start": data.get("shift_start") or "07:30 AM",
        "shift_end": data.get("shift_end") or "06:30 PM",
        "target_hours": data.get("target_hours") or 0,
        "has_logo": bool(data.get("has_logo")),
    }

def settings_dict(user, db: Session):
    rows = db.query(UserSetting).filter(UserSetting.user_email == user['email'])
    return {row.key: json.loads(row.value) for row in rows}

def logs_query(user, db: Session):
    return db.query(LogEntry).filter(LogEntry.user_email == user['email']).order_by(LogEntry.date, LogEntry.id)

@app.get("/api/bootstrap")
def bootstrap(request: Request, db: Session = Depends(get_db)):
    """Everything the dashboard needs, in a single request."""
    user = get_current_user(request)
    return {
        "user": {"email": user['email'], "name": user.get('name', ''), "picture": user.get('picture')},
        "profile": profile_dict(user, db),
        "settings": settings_dict(user, db),
        "logs": logs_query(user, db).all(),
    }

@app.get("/api/profile")
def get_profile(request: Request, db: Session = Depends(get_db)):
    return profile_dict(get_current_user(request), db)

@app.get("/api/logo")
def get_logo(request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    return {"logo_data": db.query(UserProfile.logo_data).filter(UserProfile.email == user['email']).scalar()}

@app.post("/api/profile")
def update_profile(p: ProfileUpdate, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    changes = {k: v for k, v in p.model_dump(exclude_unset=True).items() if v is not None or k == "logo_data"}

    def save():
        profile = db.get(UserProfile, user['email'])
        if not profile:
            profile = UserProfile(email=user['email'], name=user.get('name', ''), title="Project Manager")
            db.add(profile)
        for field, value in changes.items():
            setattr(profile, field, value)
        db.commit()

    save_with_retry(save, db)
    return profile_dict(user, db)

@app.get("/api/settings")
def get_settings(request: Request, db: Session = Depends(get_db)):
    return settings_dict(get_current_user(request), db)

@app.put("/api/settings")
def update_settings(s: SettingsUpdate, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    changes = {k: v for k, v in s.model_dump(exclude_unset=True).items() if v is not None}

    def save():
        for key, value in changes.items():
            db.merge(UserSetting(user_email=user['email'], key=key, value=json.dumps(value)))
        db.commit()

    save_with_retry(save, db)
    return settings_dict(user, db)

def save_with_retry(save, db: Session):
    """Two devices can create the same row at once; the second try then updates it."""
    try:
        save()
    except IntegrityError:
        db.rollback()
        save()

# --- TIME LOG ROUTES ---
@app.get("/api/logs")
def get_logs(request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    return logs_query(user, db).all()

@app.post("/api/logs")
def add_log(log: LogCreate, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    new_log = LogEntry(
        user_email=user['email'], 
        week_label=log.week_label,
        date=log.date, 
        time_in=log.time_in, 
        time_out=log.time_out, 
        lunch_hours=log.lunch_hours,
        hours=log.hours
    )
    db.add(new_log)
    db.commit()
    db.refresh(new_log)
    return new_log

@app.post("/api/logs/batch")
def add_logs(batch: LogBatch, request: Request, db: Session = Depends(get_db)):
    """Save a whole week at once: either every day is saved or none is."""
    user = get_current_user(request)
    rows = [LogEntry(user_email=user['email'], **log.model_dump()) for log in batch.logs]
    db.add_all(rows)
    db.flush()
    ids = [row.id for row in rows]
    db.commit()
    return logs_query(user, db).filter(LogEntry.id.in_(ids)).all()

@app.post("/api/logs/bulk-delete")
def delete_logs(body: LogIds, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    deleted = db.query(LogEntry).filter(
        LogEntry.id.in_(body.ids), LogEntry.user_email == user['email']
    ).delete(synchronize_session=False)
    db.commit()
    return {"deleted": deleted}

@app.put("/api/logs/{log_id}")
def update_log(log_id: int, log: LogCreate, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    db_log = db.query(LogEntry).filter(LogEntry.id == log_id, LogEntry.user_email == user['email']).first()
    if not db_log:
        raise HTTPException(status_code=404, detail="Log not found")
    
    db_log.week_label = log.week_label
    db_log.date = log.date
    db_log.time_in = log.time_in
    db_log.time_out = log.time_out
    db_log.lunch_hours = log.lunch_hours
    db_log.hours = log.hours
    db.commit()
    db.refresh(db_log)
    return db_log

@app.delete("/api/logs/{log_id}")
def delete_log(log_id: int, request: Request, db: Session = Depends(get_db)):
    user = get_current_user(request)
    db.query(LogEntry).filter(LogEntry.id == log_id, LogEntry.user_email == user['email']).delete()
    db.commit()
    return {"message": "Log deleted"}
