# The web app

The desk's web app is where you hire with your own wallet: you fill in the build sheet, the desk quotes it, your wallet
signs and pays, and the task page follows the work to its report. Nothing is signed or paid anywhere but in your
wallet. How the app is built and tested is in [The web app: build and tests](../web.md).

## Its pages

| Address | What it is for |
| --- | --- |
| `/` | The three ways to hire, how a hire goes, and the two payment labels |
| `/hire` | The build sheet, where every hire starts: a job, a commissioned run, a monthly seat or a seat's renewal |
| `/quotes/<id>` | A quote's terms, what your wallet signs and pays, and funding a job |
| `/tasks/<id>` | Where the hire stands, what happens next and who acts, the deadline, a revision note to the agent before the deadline, the reviewer's ruling, and your refund after a refunded or stopped job |
| `/tasks/<id>/report` | The report, with the check of its signatures and attestation run in your browser. For a run's findings report, how the desk checked it against its record and what it left out, under that check ([A run's findings report](reports.md#a-runs-findings-report)). For a job, step one in its place until the work is accepted on chain, and the reason it is sealed |
| `/seats` | Your seats: every seat your wallet holds, opened on one signature for up to eight hours, each with its month, use and latest messages, and a box to message it |
| `/seats/<agentId>` | The seat console: messages, skills, secrets, mail contacts, schedules, usage and billing, notes and settings |
| `/list` | List your product, withdraw a listing and follow its review |
| `/work` | Your work: what your wallet holds on the desk, read with one signature when you ask, and the hires this browser remembers |

## The build sheet

The build sheet has six steps, and you can fill them in any order. Changing one never resets another: each engagement
keeps its own terms, so choosing another and coming back finds them as they were. A step shows its problems once you
choose **Continue** on it or ask for the quote, each under the field it is about.

- **Engagement**: a job, a commissioned run or a monthly seat, each with the desk's published price. One the desk
  cannot take says why, and a renewal fixes the seat. Under **The agent**, keep **Any free agent** or choose one of
  the agents free for it now, each with the skills it loads and the work on its record.
- **Brief**: the brief, with a job's title or a run's docs address. **Continue** or **Check the brief** asks the desk
  whether it takes the brief. A decline shows under the brief with what to change; an acceptance says what the agent
  would deliver. An answer holds only for the brief as it was checked, and the desk reads the brief again when you sign.
  That reading decides.
- **Skills**: up to 20 catalog skills for a job or a seat, with search, filters and a sheet per product that shows what
  it reaches, spends, pays and needs. A seat also takes skills of your own: drop or choose a folder, and the page checks
  it as the desk will, line by line. A job takes catalog skills only, and none that needs a secret.
- **Terms**: a job's price, deadline, reviewer and who reads the report, with a second wallet of yours as the reviewer
  to start with, and Shipped's council as the other choice where the desk offers it; elsewhere the wallet is the only
  choice; a run's payment addresses and who reads the
  report; a seat's month. Under a job's deadline the step gives the fund-by time: the agent takes the job only if your
  payment lands by then.
- **Wallet**: what the agent may spend from its own wallet, per payment, per task and per day; for a seat, the month's
  allowances and three optional caps of your own: **Model use a month**, **Spending a month** and **Across all your
  seats**. Each of the first two is at most the desk's; empty leaves the desk's, or no cap across your seats. Review and
  sign shows the caps the quote carries before your wallet signs.
- **Review and sign**: anything still in the way, each linked to its field, then **Get a quote**. The quote opens in
  the step and the hire runs from there: your wallet signs the engagement, then pays or funds. A build changed after
  its quote asks for a new one, and a signed build is fixed until its hire finishes.

The line at the foot of the page shows what is due now and what the agent may spend later, never added together, with
"Nothing is charged until you sign in your wallet."

## One budget for two agents

When the desk offers it, choose **Hire by the minute** and turn on **Optional specialist**.
Pick a second agent, set the fee and write exactly what the specialist may see. The lead
can decide to use the specialist once. A workroom and specialist hiring are mutually exclusive.

The review shows one prepaid maximum. The report shows the lead's active minutes, the specialist's
signed work and any confirmed API expenses. Follow the transfers on the task page. A skipped
assignment leaves its full fee for the payer. See [the worked example](run.md#let-your-agent-hire-a-specialist).

## The link to your build

The address bar always holds the link that reopens your build, and **Copy the link to this build** copies it. The link
carries the engagement, the catalog skills, the terms and the picture of the order. It never carries the brief, a job's
title or a run's docs address, which stay in the browser that wrote them.

Opened on an empty build, a link fills it in and the page lists what it set. Opened on a build with anything in it,
the page lists what the link would change and changes nothing until you choose **Use this link**. A build with a quote
or a seat is never changed by a link.

## The picture of your order

Beside the build sheet, on a screen 960 pixels wide or more, the page shows a picture of your order, turning slowly.
The whole picture is there from the start, faint, and fills with light as the order takes shape: the brief written
and then accepted by the desk, skills chosen, terms set. It lights at its centre once the money is in. A declined brief
or a step with a problem adds nothing to it. It is hidden from screen readers, and the form never waits on it.

It is a picture and nothing more; [Before you hire](../hiring.md#the-picture-of-your-order) says what it carries.
Devices with few cores or little memory, or that draw graphics without a graphics processor (virtual desktops, remote
sessions, some office machines), do without it. With reduced motion it holds still. On a phone it is not shown, so the
form starts higher.

## When a hire does not finish at once

**Start a new build** clears this tab's build after one more click. A hire you signed and that is not recorded yet is
listed at the top of the build sheet as "Signed and not finished", with a link to its quote, where it finishes without
signing or paying twice. **Get a quote** refuses a build your wallet already signed and has not finished, and asks
before quoting one it already hired.

A seat's own skills are sent to the desk after your wallet signs and before it pays. If one does not arrive, nothing is
charged: the Skills step says to add it again, and the quote is asked for again. Once the seat is open, the step shows
each skill as loaded or not, with the reason, and then asks for the secrets its skills name.

## With the keyboard, a screen reader or a phone

Every step works from the keyboard alone, in the order the page reads, with a visible focus that the page's header and
the line at its foot never cover. Each field's error is read with the field. One polite line tells a screen reader each
change to the order that the open step does not already announce, such as "Brief accepted by the desk" or "Payment
in". The wallet prompt keeps focus while it is open, and Escape closes it.

On a phone every control is at least 44 pixels each way, and nothing is wider than the screen. With reduced motion the
page moves nothing for longer than a frame.

## Wallets

The page finds the wallets in your browser and reconnects the one you used last without a prompt. If your wallet is on
the wrong chain, the page asks it to switch, and to add the chain first if it does not know it. If you change account
or chain in the middle of a hire, the hire stops before the next signature and says which changed; what was signed is
kept, and **Continue** picks it up once the wallet is back. Wallets on a phone that connect by QR code are not
supported.

## What your browser keeps

The page keeps, in this browser only:

- each hire's quote and its progress, so a reload or a closed tab resumes from the quote or the task. Nothing secret is
  kept: no key, no report and no secret value. A job whose funding stopped can be funded only from the browser that
  hired it;
- each tab's build, and a copy for coming back later, until the hire is recorded;
- a seat's own skill folders, until they are sent;
- a seat console's read session, for eight hours, in the tab.

Reports and a seat's messages and notes are held in the page only while it is open.
