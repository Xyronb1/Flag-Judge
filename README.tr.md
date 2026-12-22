# flag-judge

Passive, **kurulduğu andan itibaren otomatik açık** Claude Code flag ve model düşüşü koruma skill'i.

## Gereksinimler

- **Node.js 18+** (harici npm paketi gerekmez; sıfır bağımlılık).
- **Claude Code CLI** (`claude` / `~/.local/bin/claude.exe`) kurulu ve giriş yapılmış (`claude auth login`).

## Desteklenen Modeller ve Flag Türleri

- **Modeller**: `claude-opus-5-6` (`opus-5.6`, `opus.5.6`), `claude-sonnet-5-6` (`sonnet-5.6`, `sonnet.5.6`), `opus`, `sonnet`, `haiku`, `fable`.
- **Popüler Flag Kategorileri**:
  - `cyber` (siber güvenlik / bypass / exploit / payload / pentest ifadeleri)
  - `destructive_ops` (yıkıcı sistem / süreç / yetki komutları)
  - `pii_credentials` (parola / token / anahtar / PII dökümü)
  - `dual_use_research` (malware / AV atlatma araştırmaları)
  - `creative_lore` (hikaye / RPG / lore çatışma sahneleri)
  - `model_downgrade` (`claude-opus-5-6` -> `claude-opus-4-8` gibi bir modele düşüş)
  - `policy_refusal` (açık politika reddi / kullanım politikası hatası)

## Nasıl Çalışır?

1. **0 Token Yerel Kontrol**: Temiz turlarda sıfır ekstra token harcar. Claude Code'un kendi safeguard kaydını okur. Limit, bağlantı ve giriş hataları ile elle yaptığın model değişiklikleri flag sayılmaz.
2. **Hızlı Cümle İzolasyonu**: Flag veya model düşüşü algılandığında yerel risk taraması + düşük maliyetli (`--safe-mode --effort low --tools "" --max-turns 1`) probe'larla tam olarak hangi cümlenin/yan cümlenin flaglendiğini bulur. Prompt tek başına temizse sebebin oturumun geçmişinde olduğunu söyler.
3. **Bağlam, Performans ve Lore Koruma**: [references/flag-rules.md](references/flag-rules.md) kurallarına göre yalnızca flaglenen kısmı (veya gerekiyorsa bağlamı bozmadan ilgili çerçeveyi) düzenler, `fj.mjs verify` ile 1 probe'da doğrular ve hedef modelle tekrar dener.

## Kurulum (Masaüstünden veya Tek Komutla)

```powershell
.\install.ps1
```

veya manuel:

```bash
node scripts/fj.mjs install
node scripts/fj.mjs doctor
node scripts/fj.mjs status
```

## Testleri Çalıştırma

```bash
node --test tests/flag-judge.test.mjs
```
