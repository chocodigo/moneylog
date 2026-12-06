#!/usr/bin/env python3
"""Anonymize real email/SMS samples into tests/fixtures without printing their content.

Input  : data/private/raw/emails/*.eml, data/private/raw/sms/*.txt   (Git-ignored)
Output : tests/fixtures/emails/*.eml, tests/fixtures/sms/*.txt
State  : data/private/anon-map.json  original -> fake values, so the same order or
         approval number becomes the same fake value in both the email and the SMS.
Extra  : data/private/redact.json    strings only the user knows (name, address ...)

Only counts are printed. Amounts, merchant names, dates and times are kept as-is.

Usage:
  python3 -I scripts/anonymize_fixtures.py --import-note FILE   split exported note into raw SMS files
  python3 -I scripts/anonymize_fixtures.py            anonymize + leak check
  python3 -I scripts/anonymize_fixtures.py --identity check that re-encoding alone
                                                      reproduces each original part
"""
import base64
import email
import email.header
import email.utils
import json
import quopri
import random
import re
import sys
from collections import Counter
from email import policy
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PRIVATE = ROOT / "data" / "private"
RAW_EMAILS = PRIVATE / "raw" / "emails"
RAW_SMS = PRIVATE / "raw" / "sms"
MAP_PATH = PRIVATE / "anon-map.json"
REDACT_PATH = PRIVATE / "redact.json"
OUT_EMAILS = ROOT / "tests" / "fixtures" / "emails"
OUT_SMS = ROOT / "tests" / "fixtures" / "sms"

FAKE_NAME = "홍길동"
FAKE_ADDR = "서울특별시 중구 예시로 12"
FAKE_DETAIL = "1동 101호"
FAKE_EMAIL_DOMAIN = "example.com"
FAKES = {"name": FAKE_NAME, "addr": FAKE_ADDR, "phone": "010-0000-0000", "other": "익명"}
PERSONAL_DOMAINS = {
    "gmail.com", "naver.com", "daum.net", "hanmail.net", "kakao.com", "nate.com",
    "icloud.com", "me.com", "outlook.com", "hotmail.com", "yahoo.com",
}
KEEP_TOP_HEADERS = {"date", "from", "to", "subject", "mime-version", "content-type", "content-transfer-encoding"}

NAME_LABELS = r"(?:구매자(?:명)?|주문자(?:명)?|주문하신\s?분|수령인|수령자|받는\s?분|받으시는\s?분|받는\s?사람|고객명|성명|예금주)"
ADDR_LABELS = r"(?:배송지(?:\s?주소)?|배송\s?주소|받는\s?주소|상세\s?주소|(?<!이메일 )(?<!이메일)주소)"
PHONE_LABELS = r"(?:연락처|휴대폰(?:\s?번호)?|휴대전화|전화번호|핸드폰)"
LABEL_KINDS = (("name", NAME_LABELS), ("addr", ADDR_LABELS), ("phone", PHONE_LABELS))
ANY_LABEL = re.compile("|".join(p for _, p in LABEL_KINDS))
HONORIFIC_SKIP = {"고객", "회원", "구매자", "판매자", "주문자", "수령인", "관리자", "담당자", "운영자", "사용자", "여러분", "받는분"}

PROVINCES = r"(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충청|충북|충남|전라|전북|전남|경상|경북|경남|제주)"
RE_ADDR_LINE = re.compile(r"(?!" + re.escape(FAKE_ADDR) + r")" + PROVINCES + r"[가-힣]*\s+[가-힣]+(?:시|군|구)\s[^<\r\n]*")
RE_ADDR_DETAIL = re.compile(r"\d{1,4}\s?동\s?\d{1,4}\s?호")
RE_URL = re.compile(r"https?://[^\s\"'<>)]+")
RE_EMAIL = re.compile(r"[\w.+*-]+@[\w-]+(?:\.[\w-]+)+")
RE_PHONE = re.compile(r"(?<!\d)01[016789]([-. ]?)(\d{3,4})\1(\d{4})(?!\d)")
RE_CARD = re.compile(r"(?<![\d*])\d{4}[- ]?[\d*]{4}[- ]?[\d*]{4}[- ]?[\d*]{3,4}(?![\d*])")
# Masked card/account/phone numbers such as 1234-56**-****-5678 or ****1234: at least 2 stars and 3 digits.
RE_MASKED_NUMBER = re.compile(r"(?<![\w*])(?=[\d*-]*\*\*)(?=(?:[\d*-]*\d){3})[\d*-]{6,}(?![\w*])")
RE_CARD_LAST4 = re.compile(r"((?:카드[^\d<\r\n]{0,6}|[가-힣]\*{1,3}[가-힣]?)\()(\d{4})(\))")
RE_BALANCE = re.compile(r"((?:잔액|누적)\s*)(\d{1,3}(?:,\d{3})+|\d+)(\s*원)")
# Counterparty line of a bank withdrawal/deposit SMS: a bare 2-4 syllable word is a person unless it is a merchant.
RE_BARE_NAME_LINE = re.compile(r"(?m)^[ \t]*([가-힣]{2,4})[ \t]*$")
RE_MASKED_NAME = re.compile(r"(?<![가-힣*])([가-힣])(\*{1,3})([가-힣]?)(?![가-힣*])")
RE_HONORIFIC = re.compile(r"(?<![가-힣])([가-힣]{2,4})(\s?)(님|고객님|회원님)")
RE_ZIP_BEFORE_ADDR = re.compile(r"(?<![\d,])\d{5}(?!\d)(?=(?:\s|&nbsp;|<[^>]*>)*" + re.escape(FAKE_ADDR) + ")")
RE_ZIP = re.compile(r"(우편번호[^0-9<\r\n]{0,10}|\()(\d{5})(?=\)|\D)")
# 6+ digits not part of an amount (1,234,567 / 1234567원) and not a CSS color (#333333).
RE_LONG_DIGITS = re.compile(r"(?<![\d,#])\d{6,}(?![\d,])(?!\s*원)")
RE_MERCHANT_TERMS = re.compile(r"쿠팡|네이버|\(주\)|㈜|주식회사")
RE_DATE_SHAPED = re.compile(r"20\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(\d{6})?")


class Anonymizer:
    def __init__(self):
        self.map = json.loads(MAP_PATH.read_text()) if MAP_PATH.exists() else {}
        for kind in ("digits", "email"):
            self.map.setdefault(kind, {})
        self.redact = load_redact()
        self.names, self.addrs, self.phones = set(self.redact["names"]), set(self.redact["addresses"]), set(self.redact["phones"])
        self.sensitive = Counter()  # original token -> kind, filled while transforming
        self.token_kind = {}
        self.stats = Counter()
        self.rng = random.SystemRandom()

    def remember(self, token, kind):
        token = token.strip()
        if len(token) >= 2:
            self.token_kind[token] = kind

    def fake_digits(self, original):
        table = self.map["digits"]
        if original not in table:
            used = set(table.values())
            while True:
                fake = str(self.rng.randint(1, 9)) + "".join(str(self.rng.randint(0, 9)) for _ in original[1:])
                if fake != original and fake not in used:
                    break
            table[original] = fake
        return table[original]

    def fake_email(self, original):
        table = self.map["email"]
        key = original.lower()
        if key not in table:
            table[key] = f"user{len(table) + 1}@{FAKE_EMAIL_DOMAIN}"
        return table[key]

    def save_map(self):
        MAP_PATH.write_text(json.dumps(self.map, ensure_ascii=False, indent=2))

    # Pass 1: collect labeled names/addresses/phones from every file so a name found
    # next to "받는분" in one email is also replaced where it appears unlabeled.
    def collect(self, text):
        for kind, label in LABEL_KINDS:
            for value in labeled_values(text, label, kind):
                {"name": self.names, "addr": self.addrs, "phone": self.phones}[kind].add(value)

    def text(self, s):
        # Last-4 first: once 홍*동 becomes 홍길동 the "(1234)" after it is no longer recognizable.
        steps = [("card_last4", lambda s: RE_CARD_LAST4.sub(self._card_last4, s))]
        steps += [(f"labeled_{kind}", lambda s, k=kind, l=label: replace_labeled(s, l, FAKES[k], self, k))
                 for kind, label in LABEL_KINDS]
        steps += [(f"literal_{kind}", lambda s, k=kind: self._literals(s, k)) for kind in ("name", "addr", "phone", "other")]
        steps += [(name, lambda s, r=regex, f=fn: r.sub(f, s)) for name, regex, fn in (
            ("url", RE_URL, self._url), ("email", RE_EMAIL, self._email), ("honorific", RE_HONORIFIC, self._honorific),
            ("masked_name", RE_MASKED_NAME, self._masked_name),
            ("card", RE_CARD, self._card), ("masked_number", RE_MASKED_NUMBER, self._card),
            ("balance", RE_BALANCE, self._balance),
            ("phone", RE_PHONE, self._phone), ("addr_line", RE_ADDR_LINE, self._addr_line),
            ("addr_detail", RE_ADDR_DETAIL, self._addr_detail), ("zip", RE_ZIP, self._zip),
            ("zip_before_addr", RE_ZIP_BEFORE_ADDR, self._zip_bare),
            ("long_digits", RE_LONG_DIGITS, self._digits))]
        for name, step in steps:
            before = len(RE_MERCHANT_TERMS.findall(s))
            s = step(s)
            lost = before - len(RE_MERCHANT_TERMS.findall(s))
            if lost:
                self.stats[f"MERCHANT_LOST_BY_{name}"] += lost
        return s

    def _literals(self, s, kind):
        values = {"name": self.names, "addr": self.addrs, "phone": self.phones, "other": self.redact["other"]}[kind]
        for v in sorted(values, key=len, reverse=True):
            if len(v) >= 2 and v in s:
                self.stats[f"{kind}_literal"] += s.count(v)
                self.remember(v, kind)
                masked = kind == "name" and RE_MASKED_NAME.fullmatch(v)
                s = s.replace(v, RE_MASKED_NAME.sub(lambda m: "홍" + m.group(2) + ("동" if m.group(3) else ""), v)
                              if masked else FAKES[kind])
        return s

    def _url(self, m):
        url = m.group()
        base = re.split(r"[?#]", url, maxsplit=1)[0]
        if base != url:
            self.stats["url_query"] += 1
            for value in re.findall(r"=([^&#]+)", url[len(base):]):
                if len(value) >= 4:
                    self.remember(value, "url_query")
        scheme, rest = base.split("://", 1)
        host, _, path = rest.partition("/")
        segs = []
        for seg in path.split("/") if path else []:
            if looks_like_token(seg):
                self.stats["url_token"] += 1
                self.remember(seg, "url_token")
                seg = "redacted"
            segs.append(seg)
        return f"{scheme}://{host}" + ("/" + "/".join(segs) if path or rest.endswith("/") else "")

    def _email(self, m):
        self.stats["email"] += 1
        self.remember(m.group(), "email")
        return self.fake_email(m.group())

    def _honorific(self, m):
        word = m.group(1)
        if word == FAKE_NAME or word in HONORIFIC_SKIP or word.endswith(("고객", "회원")):
            return m.group()
        self.stats["honorific_name"] += 1
        self.remember(word, "name")
        return FAKE_NAME + m.group(2) + m.group(3)

    def _masked_name(self, m):
        if m.group(1) == "홍" and m.group(3) in ("동", ""):
            return m.group()  # already the fake
        self.stats["masked_name"] += 1
        self.remember(m.group(), "masked_name")
        return "홍" + m.group(2) + ("동" if m.group(3) else "")

    def _card(self, m):
        self.stats["card"] += 1
        self.remember(m.group(), "card")
        return re.sub(r"\d", "0", m.group())

    def _balance(self, m):
        self.stats["balance"] += 1
        fixed = re.sub(r"\d", "0", m.group(2))
        return m.group(1) + "1" + fixed[1:] + m.group(3)

    def sms(self, s):
        if re.search(r"출금|입금|이체|송금", s):
            s = RE_BARE_NAME_LINE.sub(self._bare_name, s)
        return self.text(s)

    def _bare_name(self, m):
        word = m.group(1)
        if is_merchant(word) or word in {"출금", "입금", "이체", "송금", "잔액"}:
            return m.group()
        self.stats["counterparty_name"] += 1
        self.remember(word, "name")
        return m.group().replace(word, FAKE_NAME)

    def _card_last4(self, m):
        self.stats["card"] += 1
        self.remember(m.group(2), "card")
        return m.group(1) + "0000" + m.group(3)

    def _phone(self, m):
        if not re.sub(r"\D", "", m.group())[3:].strip("0"):
            return m.group()  # already the fake number
        self.stats["phone"] += 1
        self.remember(m.group(), "phone")
        return re.sub(r"\d", "0", m.group()).replace("000", "010", 1)

    def _addr_line(self, m):
        self.stats["address"] += 1
        self.remember(m.group(), "addr")
        return FAKE_ADDR

    def _addr_detail(self, m):
        self.stats["address_detail"] += 1
        self.remember(m.group(), "addr")
        return FAKE_DETAIL

    def _zip(self, m):
        self.stats["zipcode"] += 1
        self.remember(m.group(2), "zipcode")
        return m.group(1) + "00000"

    def _zip_bare(self, m):
        if m.group() == "00000":
            return m.group()
        self.stats["zipcode"] += 1
        self.remember(m.group(), "zipcode")
        return "00000"

    def _digits(self, m):
        d = m.group()
        if RE_DATE_SHAPED.fullmatch(d):
            self.stats["date_shaped_kept_" + str(len(d))] += 1
            return d
        self.stats["long_digits"] += 1
        self.remember(d, "digits")
        return self.fake_digits(d)


def load_redact():
    empty = {"names": [], "phones": [], "addresses": [], "other": []}
    if not REDACT_PATH.exists():
        REDACT_PATH.write_text(json.dumps(empty, ensure_ascii=False, indent=2) + "\n")
        return empty
    data = json.loads(REDACT_PATH.read_text())
    return {k: [v for v in data.get(k, []) if v] for k in empty}


def looks_like_token(seg):
    # Judge the stem: tracking pixels hide base64 recipient data in names like "<base64>.gif".
    stem = re.sub(r"\.(png|jpe?g|gif|svg|css|js|html?|do|jsp)$", "", seg, flags=re.I)
    if re.search(r"\d{5,}", stem) or re.fullmatch(r"[A-Za-z0-9+/_-]{16,}={0,2}", stem) and re.search(r"\d", stem):
        return True
    return len(stem) >= 10 and bool(re.search(r"\d", stem)) and bool(re.search(r"[A-Za-z]", stem))


def label_patterns(label):
    sep = r"[ \t]*(?:&nbsp;)*[ \t]*[:：][ \t]*(?:&nbsp;)*[ \t]*"
    same_node = re.compile(r"(" + label + sep + r")([^<\r\n|]+)")  # "구매자: A | 연락처: B" on one line
    next_node = re.compile(r"(>[^<>]{0,10}?" + label + r"[ \t]*[:：]?(?:&nbsp;|\s)*(?:<[^>]*>\s*)+)([^<\s][^<]*?)(?=\s*<)")
    next_line = re.compile(r"(?m)(^[ \t]*" + label + r"[ \t]*[:：]?[ \t]*\r?\n[ \t]*)([^\r\n]+)$")
    return same_node, next_node, next_line


# The label rules match blindly, so the captured value must look like the field it claims to be.
# Otherwise a whole paragraph after "주소" would be replaced (and globally erased elsewhere).
VALUE_SHAPES = {
    # 2-4 Hangul syllables or a masked form (홍*동). No parentheses: (주)쿠팡 is a merchant, not a person.
    "name": re.compile(r"(?!.*(?:주식회사|\(주\)|㈜))[가-힣][가-힣*]{1,3}"),
    "phone": re.compile(r"[\d*()+\s-]{7,20}"),
    "addr": re.compile(r"(?=.*[가-힣])(?=.*(?:\d|로|길|동|읍|면|리)).{4,100}"),
}
LABEL_REJECTED = []
# Merchant/brand names fit the 2-4 Hangul name shape; they must never be treated as a person.
MERCHANT_STOP = {
    "쿠팡", "쿠페이", "네이버", "네이버페이", "카카오", "카카오페이", "토스", "토스페이", "페이코", "배민", "배달의민족", "요기요",
    "지마켓", "옥션", "컬리", "마켓컬리", "무신사", "오늘의집", "당근", "이마트", "홈플러스", "다이소", "스타벅스", "올리브영",
    "나이스페이", "이지페이", "한국정보통신", "케이씨피", "삼성카드", "신한카드", "현대카드", "국민카드", "롯데카드", "우리카드",
    "하나카드", "비씨카드", "농협카드",
}


def is_merchant(v):
    return bool(RE_MERCHANT_TERMS.search(v)) or v in MERCHANT_STOP or v.endswith(("카드", "페이", "마켓", "몰", "스토어"))


def clean_value(v, kind):
    v = v.replace("&nbsp;", " ").strip()
    if not v or v in {"-", ":"} or ANY_LABEL.match(v):
        return None
    if not VALUE_SHAPES[kind].fullmatch(v) or (kind == "name" and is_merchant(v)):
        LABEL_REJECTED.append((kind, v))
        return None
    return v


def labeled_values(text, label, kind):
    out = []
    for pat in label_patterns(label):
        for m in pat.finditer(text):
            v = clean_value(m.group(2), kind)
            if v:
                out.append(v)
    return out


def replace_labeled(text, label, fake, anon, kind):
    def sub(m):
        v = clean_value(m.group(2), kind)
        if not v:
            return m.group()
        anon.stats[f"{kind}_labeled"] += 1
        anon.remember(v, kind)
        return m.group(1) + fake
    for pat in label_patterns(label):
        text = pat.sub(sub, text)
    return text


# ---------- MIME surgery: edit decoded text, re-encode with the original charset/CTE ----------

def split_entity(raw):
    m = re.search(rb"\r?\n\r?\n", raw)
    if not m:
        return raw, b"", b""
    return raw[: m.start()], raw[m.start(): m.end()], raw[m.end():]


def header_fields(head):
    return re.split(rb"(?<=\n)(?![ \t])", head + b"\n")[:-1] if head else []


def decode_header_value(field):
    name, _, value = field.partition(b":")
    value = re.sub(rb"\r?\n[ \t]+", b" ", value).strip().decode("utf-8", "replace")
    return name.decode("ascii", "replace").strip(), str(email.header.make_header(email.header.decode_header(value)))


def codec_for(meta):
    charset = meta.get_content_charset() or "us-ascii"
    return {"us-ascii": "utf-8"}.get(charset, charset)


def process_entity(raw, transform, collect=None, top=False, anon=None):
    head, sep, body = split_entity(raw)
    meta = email.message_from_bytes(head + b"\n\n", policy=policy.compat32)
    nl = b"\r\n" if b"\r\n" in head else b"\n"
    if top:
        head = process_top_headers(head, nl, transform, collect, anon)
    if meta.get_content_maintype() == "multipart":
        return head + sep + process_multipart(body, meta.get_boundary().encode(), transform, collect, anon)
    if meta.get_content_maintype() != "text":
        return head + sep + body
    return head + sep + process_leaf(body, meta, transform, collect)


def process_multipart(body, boundary, transform, collect, anon):
    delim = re.compile(rb"(?m)^--" + re.escape(boundary) + rb"(--)?[ \t]*\r?\n?")
    out, last_end = [], None
    for m in delim.finditer(body):
        if last_end is None:
            out.append(body[: m.start()])  # preamble
        else:
            seg = body[last_end: m.start()]
            core = seg.rstrip(b"\r\n")
            trail = seg[len(core):]
            out.append(process_entity(core, transform, collect, anon=anon) + trail)
        out.append(m.group())
        last_end = m.end()
        if m.group(1):
            break
    out.append(body[last_end:] if last_end is not None else body)  # epilogue
    return b"".join(out)


def process_leaf(body, meta, transform, collect):
    cte = (meta.get("Content-Transfer-Encoding") or "7bit").strip().lower()
    codec = codec_for(meta)
    core = body.rstrip(b"\r\n")
    trail = body[len(core):]
    if cte == "base64":
        lines = core.split(b"\n")
        width = len(lines[0].rstrip(b"\r"))
        nl = b"\r\n" if core.endswith(b"\r") or b"\r\n" in core else b"\n"
        data = base64.b64decode(core)
    elif cte == "quoted-printable":
        data = quopri.decodestring(core)
    else:
        data = core
    text = data.decode(codec, "surrogateescape")
    if collect:
        collect(text)
        return body
    new = transform(text).encode(codec, "surrogateescape")
    if cte == "base64":
        enc = base64.b64encode(new)
        core = nl.join(enc[i: i + width] for i in range(0, len(enc), width))
    elif cte == "quoted-printable":
        core = quopri.encodestring(new).rstrip(b"\n")
    else:
        core = new
    return core + trail


def process_top_headers(head, nl, transform, collect, anon):
    out = []
    for field in header_fields(head):
        name, value = decode_header_value(field)
        key = name.lower()
        if collect:
            if key in {"to", "from", "delivered-to"}:
                display, addr = email.utils.parseaddr(value)
                if display and (key != "from" or addr.split("@")[-1].lower() in PERSONAL_DOMAINS):
                    collect_names(anon, display)
            continue
        if key not in KEEP_TOP_HEADERS:
            anon.stats["header_dropped"] += 1
            continue
        if key == "to" or (key == "from" and email.utils.parseaddr(value)[1].split("@")[-1].lower() in PERSONAL_DOMAINS):
            addr = email.utils.parseaddr(value)[1]
            anon.remember(addr, "email")
            out.append(f"{name}: {anon.fake_email(addr)}".encode() + nl)
            anon.stats[f"header_{key}"] += 1
        elif key == "subject":
            new = transform(value)
            if new == value:
                out.append(field)
            else:
                out.append(f"{name}: ".encode() + email.header.Header(new, "utf-8").encode().encode() + nl)
                anon.stats["header_subject"] += 1
        else:
            out.append(field)
    return b"".join(out).rstrip(b"\r\n")


def collect_names(anon, display):
    display = display.strip().strip("'\"")
    if (VALUE_SHAPES["name"].fullmatch(display) or re.fullmatch(r"[A-Za-z][A-Za-z .'-]{1,40}", display)) and not is_merchant(display):
        anon.names.add(display)
    else:
        LABEL_REJECTED.append(("display_name", display))


# ---------- leak check ----------

def extract_texts(raw, headers=True):
    msg = email.message_from_bytes(raw, policy=policy.default)
    # A PG's own sender address is public; a forwarding account's From was already replaced.
    texts = [str(v) for k, v in msg.items() if headers
             and not (k.lower() == "from" and email.utils.parseaddr(str(v))[1].split("@")[-1].lower() not in PERSONAL_DOMAINS)]
    for part in msg.walk():
        if part.get_content_maintype() == "text":
            texts.append(part.get_content())
    return "\n".join(texts)


def base64_secret(chunk):
    try:
        decoded = base64.b64decode(chunk + "=" * (-len(chunk) % 4)).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return False
    return bool(RE_EMAIL.search(decoded) or re.search(r"\d{6,}", decoded))


def leak_report(name, text, anon):
    found = Counter()
    for token, kind in anon.token_kind.items():
        if token in (FAKE_NAME, FAKE_ADDR, FAKE_DETAIL) or token.endswith("@" + FAKE_EMAIL_DOMAIN):
            continue
        if re.fullmatch(r"\d+", token):
            hit = re.search(r"(?<!\d)" + token + r"(?!\d)", text)
        else:
            hit = token in text
        if hit:
            found[kind] += 1
    patterns = {
        "non_example_email": [e for e in RE_EMAIL.findall(text) if not e.endswith("@" + FAKE_EMAIL_DOMAIN)],
        "nonzero_phone": [p for p in RE_PHONE.finditer(text) if re.sub(r"\D", "", p.group())[3:].strip("0")],
        "url_with_query": [u for u in RE_URL.findall(text) if re.search(r"[?#]", u)],
        "base64_hidden": [b for b in re.findall(r"[A-Za-z0-9+/]{16,}={0,2}", text) if base64_secret(b)],
        "nonzero_last4": [d for d in re.findall(r"[가-힣*]\((\d{4})\)", text) if d != "0000"],
    }
    for k, v in patterns.items():
        if v:
            found[k] += len(v)
    status = "OK" if not found else "LEAK"
    print(f"  leak-check {name}: {status} {dict(found) if found else ''}")
    return not found


# Amounts, dates and times must survive anonymization exactly (the parser tests depend on them).
FORMAT_CHECKS = {
    "amounts": re.compile(r"(?<!잔액 )(?<!잔액)(?<!누적 )(?<!누적)(?<![\d,])\d{1,3}(?:,\d{3})+"),
    "dates_md": re.compile(r"(?<![\d/])\d{1,2}/\d{1,2}(?![\d/])"),
    "dates": re.compile(r"20\d\d\s?[.\-/년]\s?\d{1,2}\s?[.\-/월]\s?\d{1,2}"),
    "times": re.compile(r"(?<!\d)\d{1,2}:\d{2}(?::\d{2})?"),
    "merchant_terms": RE_MERCHANT_TERMS,
}


def shape(token):
    classes = "".join(sorted({"H" if re.match(r"[가-힣]", c) else "D" if c.isdigit() else "L" if c.isascii() and c.isalpha()
                              else "S" if c.isspace() else "P" for c in token}))
    return f"{len(token)}{classes}"


def import_note(path):
    """Split an exported Notes plaintext into one raw SMS file per message.

    A message starts at a "[Web발신]" line. The first line is the note title; lines before the
    first message without any digit are headings, the rest form one message.
    """
    lines = re.split(r"\r\n|\r|\n", Path(path).read_text(encoding="utf-8"))[1:]
    messages, current = [], []
    for line in lines:
        if line.strip() == "[Web발신]" and current:
            messages.append(current)
            current = []
        if current or line.strip() == "[Web발신]" or re.search(r"\d", line):
            current.append(line)
    if current:
        messages.append(current)
    RAW_SMS.mkdir(parents=True, exist_ok=True)
    for i, msg in enumerate(messages, 1):
        while msg and not msg[-1].strip():
            msg.pop()
        (RAW_SMS / f"sms-{i:02d}.txt").write_text("\n".join(msg) + "\n", encoding="utf-8")
    print(f"imported {len(messages)} messages, lines per message: {[len(m) for m in messages]}")


def main():
    if "--import-note" in sys.argv:
        import_note(sys.argv[sys.argv.index("--import-note") + 1])
        return
    identity = "--identity" in sys.argv
    anon = Anonymizer()
    emails = sorted(RAW_EMAILS.glob("*.eml"))
    sms = sorted(RAW_SMS.glob("*.txt")) if RAW_SMS.exists() else []

    if identity:
        ok = True
        for path in emails:
            raw = path.read_bytes()
            same = extract_texts(process_entity(raw, lambda s: s, anon=anon)) == extract_texts(raw)
            body_same = split_entity(process_entity(raw, lambda s: s, anon=anon))[2] == split_entity(raw)[2]
            print(f"  identity {path.name}: decoded_text_equal={same} body_bytes_equal={body_same}")
            ok &= same and body_same
        sys.exit(0 if ok else 1)

    for path in emails:
        process_entity(path.read_bytes(), None, collect=anon.collect, top=True, anon=anon)
    for path in sms:
        anon.collect(path.read_text(encoding="utf-8"))

    OUT_EMAILS.mkdir(parents=True, exist_ok=True)
    OUT_SMS.mkdir(parents=True, exist_ok=True)
    outputs = []
    for i, path in enumerate(emails, 1):
        raw = path.read_bytes()
        frm = email.message_from_bytes(raw, policy=policy.compat32).get("From", "")
        domain = email.utils.parseaddr(frm)[1].split("@")[-1].lower()
        label = "forwarded" if domain in PERSONAL_DOMAINS else domain.split(".")[0]
        before = Counter(anon.stats)
        out = process_entity(raw, anon.text, top=True, anon=anon)
        dest = OUT_EMAILS / f"{i:02d}-{label}.eml"
        dest.write_bytes(out)
        outputs.append((dest, extract_texts(out)))
        print(f"{path.name} -> {dest.relative_to(ROOT)}  replaced: {dict(anon.stats - before)}")
    for path in sms:
        before = Counter(anon.stats)
        dest = OUT_SMS / path.name
        out = anon.sms(path.read_text(encoding="utf-8"))
        dest.write_text(out, encoding="utf-8")
        outputs.append((dest, out))
        print(f"{path.name} -> {dest.relative_to(ROOT)}  replaced: {dict(anon.stats - before)}")
    anon.save_map()

    print(f"redact.json entries: names={len(anon.redact['names'])} phones={len(anon.redact['phones'])} "
          f"addresses={len(anon.redact['addresses'])} other={len(anon.redact['other'])}")
    print(f"collected labeled values: names={len(anon.names)} addresses={len(anon.addrs)} phones={len(anon.phones)}")
    # Shapes only (length + character classes) so false-positive "names" are visible without printing them.
    for kind in ("name", "addr", "phone", "masked_name"):
        shapes = sorted(shape(t) for t, k in anon.token_kind.items() if k == kind)
        print(f"  {kind} token shapes: {shapes}")
    rejected = sorted({(k, shape(v)) for k, v in LABEL_REJECTED})
    print(f"  labeled values rejected by shape (left unchanged): {rejected}")
    ok = all([leak_report(dest.name, text, anon) for dest, text in outputs])
    for path, (dest, text) in zip(emails + sms, outputs):
        if path.suffix == ".eml":
            original, text = extract_texts(path.read_bytes(), headers=False), extract_texts(dest.read_bytes(), headers=False)
        else:
            original = path.read_text(encoding="utf-8")
        same = {k: sum((Counter(r.findall(original)) - Counter(r.findall(text))).values()) == 0
                   and sum((Counter(r.findall(text)) - Counter(r.findall(original))).values()) == 0
                for k, r in FORMAT_CHECKS.items()}
        print(f"  format-check {dest.name}: {same}")
        ok &= all(same.values())
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
