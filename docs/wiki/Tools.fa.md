<div dir="rtl">

# مرجع ابزارها

همه ابزارها از طریق `tools/call` در MCP فراخوانی می‌شوند. ابزارهای مشخص‌شده با **billing** یا **write** ابتدا اسکوپ‌های `OTPY_USER_KEY` را به‌صورت زنده با API تأیید می‌کنند؛ خطاها با نتیجه `isError` و پیام واضح برمی‌گردند.

## ابزارهای خواندنی (کلید API پروژه)

### `get_usage`

آمار مصرف OTP امروز.

- **ورودی:** ندارد
- **خروجی:** `{ free_used_today, free_quota_today, paid_today, daily_limit }`
- **اعتبار:** `OTPY_API_KEY`

### `get_integration_snippet`

اسنیپت ادغام آماده برای یک زبان.

- **ورودی:** `language` (الزامی) — یکی از `nodejs`، `python`، `go`، `php`، `curl`، `csharp`
- **خروجی:** متن اسنیپت کد. `nodejs` از پکیج `@o-t-p-y/sdk` استفاده می‌کند؛ بقیه زبان‌ها از HTTP خام.
- **اعتبار:** `OTPY_API_KEY`

## ابزارهای صورتحساب (کلید کاربری، اسکوپ `billing`)

### `get_balance`

موجودی فعلی کیف پول برای یک پروژه.

- **ورودی:** `project_id` (الزامی)
- **فراخوانی:** `GET /v1/mcp-scope/balance?project_id=...`
- **خروجی:** `{ balance_toman }` (تومان؛ `null` وقتی کیف پولی نیست)
- **اعتبار:** `OTPY_USER_KEY` با `billing`

### `list_api_keys`

لیست کلیدهای API یک پروژه و محدودیت‌هایشان.

- **ورودی:** `project_id` (الزامی)
- **فراخوانی:** `GET /v1/mcp-scope/projects/:projectId/api-keys`
- **خروجی:** `{ api_keys: [{ id, name, key_prefix, is_enabled, version, limit_daily_otp, limit_weekly_otp, limit_monthly_otp, limit_daily_balance_toman, limit_weekly_balance_toman, limit_monthly_balance_toman, created_at, disabled_at }] }`
- **اعتبار:** `OTPY_USER_KEY` با `billing`

## ابزارهای نوشتن (کلید کاربری، اسکوپ `write`)

### `send_test_otp`

ارسال کد OTP آزمایشی به یک شماره.

- **ورودی:** `phone` (الزامی، `09xxxxxxxxx`)
- **فراخوانی:** `POST /v1/otp/send`
- **اعتبار:** `OTPY_API_KEY` + `OTPY_USER_KEY` با `write`

### `verify_test_otp`

تایید کد OTP آزمایشی.

- **ورودی:** `phone` (الزامی)، `code` (الزامی)
- **فراخوانی:** `POST /v1/otp/verify`
- **خروجی:** `{ verified: boolean }` (فقط بولین)
- **اعتبار:** `OTPY_API_KEY` + `OTPY_USER_KEY` با `write`

### `create_api_key`

ساخت کلید API جدید برای پروژه با محدودیت‌های دلخواه.

- **ورودی:** `project_id` (الزامی)، `name` (الزامی)، `limit_daily_otp?`، `limit_weekly_otp?`، `limit_monthly_otp?`
- **فراخوانی:** `POST /v1/mcp-scope/projects/:projectId/api-keys`
- **خروجی هنگام ساخت:** `{ api_key_id, api_key, key_prefix, version }` — سکرت خام `api_key` **فقط یک بار** برگردانده می‌شود؛ فقط هش SHA-256 و پیشوند آن ذخیره می‌شود.
- **خروجی هنگام replay:** `{ api_key_id, key_prefix, version, replayed: true }` — همان درخواست تکراری فقط متادیتا برمی‌گرداند، هرگز دوباره سکرت نه.
- **اعتبار:** `OTPY_USER_KEY` با `write` (و نقش admin/dev در پروژه، اعمال‌شده در SQL)

## ابزارهای معرفی (کلید کاربری؛ خواندن با `billing`، نوشتن با `write` + `billing`)

همه ابزارهای معرفی مسیر `/v1/mcp-scope/referral*` را با **کلید کاربری** (نه کلید API پروژه) صدا می‌زنند. کلیدهای محدود به پروژه‌های مشخص رد می‌شوند (`forbidden`). مبالغ به تومان هستند؛ درآمد علامت‌دار و موجودی‌های منفی بدون تغییر برمی‌گردند.

### `referral_overview`

نمای کلی معرفی را دقیقاً همان‌طور که API برمی‌گرداند بگیرید.

- **ورودی:** ندارد
- **فراخوانی:** `GET /v1/mcp-scope/referral`
- **خروجی:** `{ referral_code, can_change_code, referral_percent, referral_fee_percent, referral_cashout_min_toman, balance_toman, total_earned_toman, referee_count, cashouts: [{ id, gross_toman, fee_toman, net_toman, fee_percent, status, bank_reference, reject_reason, created_at, resolved_at }] }`
- **اعتبار:** `OTPY_USER_KEY` با `billing`؛ کلیدهای محدود به پروژه رد می‌شوند

### `referral_earnings`

فهرست درآمد معرفی علامت‌دار با صفحه‌بندی cursor.

- **ورودی:** `from?`، `to?` (`YYYY-MM-DD`؛ هر دو را با هم بدهید)، `referee_id?`، `cursor?`، `limit?` (۱ تا ۱۰۰۰، پیش‌فرض ۵۰)، `format?` (`json` یا `csv`، پیش‌فرض `json`)
- **فراخوانی:** `GET /v1/mcp-scope/referral/earnings` (برای CSV، `format=csv`)
- **خروجی:** مبالغ تومانی علامت‌دار (clawback منفی؛ موجودی می‌تواند منفی باشد). خروجی CSV از API بدون تغییر عبور داده می‌شود و در صورت وجود صفحه‌های بیشتر اعلان صفحه‌بندی دارد. اگر صفحه‌ی بیشتری وجود دارد، هر دو قالب اعلام می‌کنند و cursor بعدی را برمی‌گردانند؛ تا پایان cursor را دنبال کنید و نتیجه را کوتاه نکنید.
- **اعتبار:** `OTPY_USER_KEY` با `billing`؛ کلیدهای محدود به پروژه رد می‌شوند

### `referral_set_code`

تغییر کد معرف فقط یک بار و برای همیشه.

- **ورودی:** `code` (الزامی)، `confirm` (الزامی؛ باید `true` باشد)
- **فراخوانی:** `PUT /v1/mcp-scope/referral/code` با `{ code }`
- **هشدار:** بدون `confirm: true` هیچ درخواستی به API فرستاده نمی‌شود و هشدار توضیح می‌دهد که کد فقط **یک بار** و برای همیشه تغییر می‌کند، قابل بازگشت نیست و کد و لینک‌های قبلی از کار می‌افتند.
- **خروجی:** `{ ok: true }` در موفقیت؛ خطاهای مستند با کد اصلی نگاشت می‌شوند (مثلاً `invalid`، `taken`، `already_changed`).
- **اعتبار:** `OTPY_USER_KEY` با `write` + `billing`؛ کلیدهای محدود به پروژه رد می‌شوند

### `referral_cashout`

درخواست برداشت از موجودی معرفی به شبای ذخیره‌شده در صفحه‌ی «کسب درآمد» داشبورد.

- **ورودی:** `amount_toman` (الزامی؛ عدد صحیح مثبت و safe)، `confirm` (الزامی؛ باید `true` باشد)، `idempotency_key?` (حداکثر ۱۰۰ کاراکتر؛ در صورت نبودن UUID تولید می‌شود)
- **فراخوانی:** `POST /v1/mcp-scope/referral/cashouts` با `{ amount_toman, idempotency_key }`
- **هشدار:** بدون `confirm: true` هیچ درخواستی به API فرستاده نمی‌شود و هشدار توضیح می‌دهد که پول جابه‌جا می‌شود و کارمزد دارد؛ کارمزد و حداقل فعلی را از `referral_overview` یا داشبورد بخوانید (هیچ نرخ یا حداقلی هاردکد نشده).
- **خروجی:** نتیجه API به‌همراه `idempotency_key` استفاده‌شده. ثبت شبا فقط در داشبورد است (ابزاری ندارد)؛ وقتی API خطای `iban_required` برگرداند، شبا را در صفحه‌ی «کسب درآمد» داشبورد اضافه کنید. کلید همیشه برگردانده می‌شود و توصیه‌ی تلاش مجدد با نتیجه هم‌خوان است: خطای انتقال، timeout، HTTP 5xx یا بدنه‌ی نامعتبر در پاسخ موفق می‌گویند ممکن است درخواست اول انجام شده باشد و با همان کلید تلاش شود؛ `conflict` می‌گوید کلید جدید برای درخواست متفاوت و بررسی `referral_overview`؛ سایر 4xx و خطای چک محلی اسکوپ می‌گویند هیچ پولی جابه‌جا نشده است. ابزار هرگز خودکار دوباره تلاش نمی‌کند.
- **اعتبار:** `OTPY_USER_KEY` با `write` + `billing`؛ کلیدهای محدود به پروژه رد می‌شوند

### `referral_transfer`

انتقال از موجودی معرفی به کیف پول اصلی.

- **ورودی:** `amount_toman` (الزامی؛ عدد صحیح مثبت و safe)، `confirm` (الزامی؛ باید `true` باشد)، `idempotency_key?` (حداکثر ۱۰۰ کاراکتر؛ در صورت نبودن UUID تولید می‌شود)
- **فراخوانی:** `POST /v1/mcp-scope/referral/transfers` با `{ amount_toman, idempotency_key }`
- **هشدار:** بدون `confirm: true` هیچ درخواستی به API فرستاده نمی‌شود و هشدار توضیح می‌دهد که پول به کیف پول اصلی منتقل می‌شود و کارمزد دارد؛ کارمزد فعلی را از `referral_overview` یا داشبورد بخوانید (هیچ نرخی هاردکد نشده).
- **خروجی:** نتیجه API به‌همراه `idempotency_key`؛ خطا یا timeout همچنان کلید و توصیه‌ی هم‌خوان با نتیجه را برمی‌گرداند (انتقال/timeout/5xx/بدنه‌ی نامعتبر → تلاش با همان کلید؛ `conflict` → کلید جدید و بررسی `referral_overview`؛ سایر 4xx/خطای اسکوپ → هیچ پولی جابه‌جا نشده). هرگز خودکار تلاش نمی‌شود.
- **اعتبار:** `OTPY_USER_KEY` با `write` + `billing`؛ کلیدهای محدود به پروژه رد می‌شوند

## رفتار خطا

- نبود `project_id` در ابزاری که به آن نیاز دارد → `isError: "project_id is required."`
- `OTPY_USER_KEY` تنظیم نشده → ابزارهای write/billing با دستورالعمل راه‌اندازی رد می‌شوند.
- اسکوپ کم است (`write`/`billing` برابر false) → `isError` با نام اسکوپ کم‌مانده.
- پروژه گرنت نشده → `isError` با نام پروژه و محل گرنت کردن.
- ابزارهای معرفی با کلید کاربری محدود به پروژه → `isError` که می‌گوید کلید کاربری نامحدود لازم است و کد اصلی `forbidden` حفظ می‌شود.
- `iban_required` در برداشت → `isError` که می‌گوید شبا را در صفحه‌ی «کسب درآمد» داشبورد اضافه کنید، با حفظ کد `iban_required`.
- سایر خطاهای API معرفی → پیام کوتاه و واضح با حفظ کد اصلی (مثلاً `bad_date_range`، `bad_cursor`، `taken`، `already_changed`، `kyc_required`، `below_minimum`، `insufficient`، `pending_exists`، `conflict`).

</div>
