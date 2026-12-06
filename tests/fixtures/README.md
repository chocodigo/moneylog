# 테스트 샘플 (tests/fixtures)

실제 수집 데이터를 **익명화한 샘플**과 정답(`expected.json`)을 둔다. 코드가 생성한 가짜 데이터를 실제 수집 데이터처럼 섞지 않는다.

## 폴더 구조

```
tests/fixtures/
  emails/NN-<발신처>.eml  emails/expected.json   익명화한 실제 메일 (MIME 원형 유지)
  sms/sms-NN.txt          sms/expected.json      익명화한 실제 문자 (1파일 1건)
  pairs/expected.json                            같은 결제의 메일·문자 쌍 (PRD 7장)
  _template/expected.json                        (구버전 v1 단일 케이스 템플릿)
```

- 폴더당 `expected.json` 하나에 `samples[]`로 샘플별 정답을 둔다.
- 메일·문자 쌍은 양쪽 샘플의 `payment_group`과 `duplicate.pair_id`를 같은 값(P1, P2 ...)으로 두고, `pairs/expected.json`에 쌍 단위 기대값을 둔다.
- 아직 실제 샘플이 없는 v1 케이스 폴더(`email/discount-shipping`, `pairs/duplicate-email-sms`, `sms/kakaopay-topup`, `sms/cancel-refund`)는 `pending_real_sample` 상태로 남아 있다. 충전·취소·환불 샘플은 아직 없다.

### 익명화 방법

`python3 -I scripts/anonymize_fixtures.py` (로컬, 표준 라이브러리만). 원본은 `data/private/raw/`, 원본→가짜 값 매핑은 `data/private/anon-map.json`(같은 주문·승인번호는 메일·문자에서 같은 가짜 값), 사용자만 아는 문자열은 `data/private/redact.json`. 스크립트는 개수만 출력하고 다음을 자체 검사한다: 재인코딩만 했을 때 본문 바이트 일치(`--identity`), 수집한 민감 토큰 잔존 0, 쿼리스트링·base64 숨김 값 0, 금액·날짜·시각·가맹점 표기 개수 원본과 일치. 메모 앱에서 내보낸 문자 목록은 `--import-note FILE`로 1건 1파일로 나눈다.

## 원본과 익명화본 위치

- 원본(실제 메일·문자): `data/private/` (Git 제외). 여기서 익명화해 이 폴더로 옮긴다.
- 이 폴더에는 **익명화를 마친 파일만** 둔다. 가상으로 만든 샘플은 `provenance: "synthetic"`으로 표시하고 `data/samples/`에 둔다.
- 정확도 수치는 `provenance: "real_anonymized"` 샘플로 측정한 값만 문서에 쓴다.

## 필요한 샘플 목록

| # | 종류 | 파일 | 비고 |
|---|---|---|---|
| 1 | 같은 결제의 메일 + 문자 | pairs/duplicate-email-sms/ | 시각이 함께 보이게. 가능하면 5분 이내(높음) 1쌍, 5~60분(낮음) 1쌍 |
| 2 | 할인·배송비 포함 주문메일 | email/discount-shipping/ | 상품합계≠최종 결제액인 것 |
| 3 | 카카오페이머니 충전 문자 | sms/kakaopay-topup/ | |
| 4 | 취소·환불 문자 | sms/cancel-refund/ | 원 결제 문자도 있으면 같이 |
| 5 | (선택) 일반 카드 승인 문자, 일반 주문메일 | 케이스 폴더 추가 | 기본 PAYMENT 확인용 |
| 6 | (선택) 송금, 판별 불가 문자 | 케이스 폴더 추가 | TRANSFER, UNKNOWN 확인용 |

## 익명화 기준

**바꾸는 것**
- 이름(본인·수령인), 전화번호, 주소·상세주소·우편번호
- 이메일 주소, 카카오페이·간편결제 계정
- 카드번호, 계좌번호 (끝 4자리 포함 `0000`으로)
- 주문번호, 승인번호, 운송장번호 → 임의 값으로, **같은 결제의 메일·문자에서는 같은 값으로 통일**
- 문자 내 잔액 → 고정 숫자로

**그대로 두는 것** (테스트에 필요)
- 가맹점명, 카드사명, 금액(상품·할인·배송비·최종), 결제·충전·취소 문구, 시각의 시:분
- 날짜를 바꾸려면 한 쌍 안의 모든 시각을 **같은 일수만큼** 이동한다 (시각 차이 보존).

**원칙**
- 원문의 줄바꿈, 이모지, 띄어쓰기, 오탈자를 고치지 않는다. 파서 입력은 원문 그대로여야 한다.
- 익명화가 끝나면 `expected.json`의 `anonymized`를 `true`로 바꾸기 전에 사용자가 직접 한 번 더 훑어본다.
- 의심스러우면 바꾼다.

## expected.json 구조 (v2)

샘플 하나(`samples[]`의 원소):

| 필드 | 설명 |
|---|---|
| `id`, `input_file` | 샘플 이름, 입력 파일명 |
| `provenance` | `real_anonymized` / `synthetic` / `unverified`(실제 수신 여부 확인 필요) |
| `anonymized` | 사용자가 익명화본을 직접 훑어본 뒤에만 `true` |
| `status` | `ready_for_review` / `needs_user_input` / `ready` |
| `payment_group` | 같은 결제의 메일·문자가 공유하는 값, 없으면 null |
| `ground_truth` | (선택) 원문에 없고 사용자가 알려준 실제 내용. `expected`는 원문만으로 뽑을 수 있는 값이고, 둘이 다르면 사용자 확인으로 보완해야 하는 건이다 |
| `same_input_as` | (선택) 같은 출처로 두 번 들어온 같은 입력의 원래 샘플 id. 입력 중복 방지 대상, 합계에 한 번만 집계 |
| `expected.event_type` | PAYMENT / TOP_UP / TRANSFER / REFUND / UNKNOWN |
| `expected.merchant`, `merchant_normalized` | 원문 가맹점명, 정규화 결과 |
| `expected.payment_channel`, `payment_method` | PG·간편결제, 카드·계좌 표기 (원문 그대로) |
| `expected.items[]` | 상품명·금액·수량. 원문에 없는 값은 null |
| `expected.paid_amount` | 실제로 빠져나간 돈 (카드·계좌 결제액, 원 단위 정수). 판별 불가면 null |
| `expected.amount_candidates` | 원문의 결제 관련 금액 전체(0원·잔액 제외). LLM 금액이 여기 없으면 미확인 (PRD 6장) |
| `expected.amount_breakdown` | `items_total`(상품금액), `discount`(쿠폰·포인트 사용 등 할인 합계), `shipping_fee`, `points_used`(할인 중 포인트 사용분), `order_total`(주문금액). 원문에 없으면 null |
| `expected.category` | PRD 5.1 카테고리 중 하나, 판단 근거가 없으면 null |
| `expected.classification` | PAYMENT만: 분류됨 / 미분류(category null). 그 외 이벤트는 null (PRD 5.2) |
| `expected.confirmation` | 결제 확정 여부. 확정 / 미확인 (금액 검증 실패, UNKNOWN, TOP_UP이면 미확인. 카테고리와는 무관, PRD 5.2) |
| `expected.counts_toward_confirmed_total` | PAYMENT이면서 확정일 때만 true (미분류도 포함). 같은 출처 입력 중복(`same_input_as`)은 false |
| `expected.times` | `ordered_at`, `approved_at` (ISO 8601 +09:00, 날짜만 있으면 날짜만), `time_precision`(second/minute/day), 메일은 `email_sent_at`(Date 헤더, 결제 시각 아님), 문자는 `year_source`(문자에 연도가 없어 수신 시각에서 가져옴) |
| `expected.order_id`, `approval_no` | 익명화된 주문·승인번호 (입력 중복 방지 확인용) |
| `duplicate` | `expected_candidate`, `pair_id`, `likelihood`(높음/낮음/null), `compared_time_kind`(주문/승인/수신) |
| `notes` | 판단 근거, 예외, 검토가 필요한 점 |

`pairs/expected.json`은 쌍마다 금액, 정규화 가맹점명, 비교한 시각 두 개, `time_gap_minutes`, `likelihood`를 두고, 후보가 되면 안 되는 조합(`not_pairs`)과 정답이 전제하는 정규화 규칙(`normalization_required`)을 함께 적는다.
