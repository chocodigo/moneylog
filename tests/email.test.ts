import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { htmlToText, matchOrderEmail } from "../src/core/email.ts";
import { loadSampleEmails } from "../src/integrations/sampleEmails.ts";

const FIXTURE_DIR = "tests/fixtures/emails";

interface ExpectedSample {
  input_file: string;
  expected: { paid_amount: number | null; merchant_normalized: string | null };
}

test("익명화 샘플 메일 6건을 모두 주문 메일로 판정하고 본문에 결제 금액이 남아 있다", async () => {
  const expected = JSON.parse(await readFile(`${FIXTURE_DIR}/expected.json`, "utf8")) as { samples: ExpectedSample[] };
  const samples = await loadSampleEmails(FIXTURE_DIR);

  assert.equal(samples.length, expected.samples.length);
  for (const sample of expected.samples) {
    const loaded = samples.find((s) => s.file === sample.input_file);
    assert.ok(loaded, `${sample.input_file} 로드 실패`);
    assert.notEqual(matchOrderEmail(loaded.email), null, `${sample.input_file} 필터 누락`);

    const amount = sample.expected.paid_amount;
    if (amount !== null) {
      assert.ok(loaded.email.bodyText.includes(amount.toLocaleString("en-US")), `${sample.input_file} 본문에 ${amount} 없음`);
    }
    // EUC-KR(ks_c_5601-1987) 메일도 한글이 깨지지 않아야 한다
    assert.ok(loaded.email.bodyText.includes("결제"), `${sample.input_file} 한글 디코딩 실패`);
  }
});

test("쿠팡·네이버페이 결제가 아닌 메일은 걸러낸다", () => {
  const notOrders = [
    "[쿠팡] 오늘의 특가 알림",
    "쿠팡 로켓배송 상품이 출발했습니다",
    "[네이버페이] 포인트 적립 안내",
    "카카오페이 결제 내역입니다",
    "",
  ];
  for (const subject of notOrders) {
    assert.equal(matchOrderEmail({ subject }), null, subject);
  }
  assert.equal(matchOrderEmail({ subject: "NHN KCP - 쿠팡(쿠페이)의 결제 내역입니다." }), "coupang");
  assert.equal(matchOrderEmail({ subject: "FW: [네이버페이] 결제하신 내역을 안내해드립니다." }), "naverpay");
});

test("HTML을 텍스트로 바꿀 때 태그, 스타일, 엔티티를 정리한다", () => {
  const html = "<html><head><style>td{color:red}</style></head><body><table><tr><td>결제금액</td><td>17,300&nbsp;원</td></tr><tr><td>A&amp;B&#44;C</td></tr></table></body></html>";
  assert.equal(htmlToText(html), "결제금액 17,300 원\nA&B,C");
});
