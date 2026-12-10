# UI rules

OwnChats' admin pages share one look with two other apps its author runs behind the same sign-in: the same top bar, grid, colours, type and parts, so moving between them through the app switcher feels like one family. The only thing that differs per app is the colour of its letter mark in the switcher. OwnChats' O is teal. A copy of OwnChats run by someone else gets the same look with no other app, since the switcher only appears when `APP_SWITCHER` is set.

Every value below lives once, in `src/pages/html.ts`. A page uses the parts and classes written there and never writes a colour, a size or a space of its own.

## Principles

1. **The job first.** What the owner has to do comes first on a page, on a phone too. What they read comes after.
2. **One filled button per view**, in ink: the one thing to do now ("New campaign", "Save", "Sign in"). Every other button is outlined.
3. **What presses looks it.** A button has a border, a row opens its page from anywhere on it, a link is underlined in the text's own colour, a tab is a word with its count. Nothing else is drawn like a button.
4. **Few words.** A title up to 8 words, a status line up to 8, a button up to 4. A button says what it does. Explanations of how something works sit behind a fold ("How it works", "What it does") or on the campaign's own page, never in the way. No em dashes.

## Layout

5. **The frame.** One centred frame 1100 wide. A page read top to bottom uses its left 756; a wide table (Activity) may use all of it. So every page's name starts at the same left edge. A page without the top bar (sign in, privacy, terms) is one centred 756 column.
6. **The page head.** The page's name (26, weight 750), one small fact beside it, and its buttons at the right on the same line. A campaign's head leads with its Reel's cover and its video id.
7. **Sections and cards.** A section's label sits above its card in small capitals, with the count after a dot ("TO CHECK · 6"). A card has a 1px line and 12px corners and holds one list or one thing.
8. **Three widths.** Phone under 520, middle, wide from 900. Under 900 the tabs move to a menu fixed at the foot, and the top bar keeps the letter mark and "···". On a phone every target is at least 44 high, fields are 16 so the page does not zoom, and a wide table scrolls sideways inside its card.

## The look

9. **Tokens.** Two surfaces (the page and a card), three inks (ink for what matters, grey for detail, faint for what is not yet), a line, and the meaning colours below, each in light and in dark. Spaces of 4, 8, 12, 16 and 24. Corners of 12 on a card or tile, 8 on a button, field or row highlight, round on a pill.
10. **Type by job.** 26 a page's name, 22 a tile's number, 17 a section title, 15 a row and body text, 13 a status line and a button, 12 a label in small capitals. Weights 400, 650 and 750 only. Monospace for ids only (`SF-61`, codes, addresses to copy).

## Colour

11. **One meaning each.**

| Colour | Means | In OwnChats |
| --- | --- | --- |
| Ink | what matters now | titles, the filled button, the chosen tab |
| Orange | the owner's to do | a line under Needs you, a setup step still to do |
| Teal | running on its own | a campaign's switch while on, the O in the switcher |
| Green | good news | a sent DM, a saved email, a setup step that works |
| Red | bad news | a failed send, an error |
| Amber | a warning | comments to check, a quiet campaign, Meta near its limit |
| Grey | nothing to look at | details, an off campaign, a skipped comment |

## Parts

12. **Rows.** A campaign row is its Reel's cover (none while it waits for its post), the video id in grey mono, the title, a pill for a Trial Reel, an amber "N to check" tag when comments wait, one status line, and the six counters (asked, answered, tapped, got the link, clicked, gave their email) in compact numbers once there is any. The switch is the one thing at its right end; the rest of the row opens the campaign.
13. **Tabs** are one line of names with counts, the chosen one underlined in ink: the All, On, Off and Quiet filter, Activity's views, a campaign's comments.
14. **The switch** turns a campaign or a setting on and off. It is teal while on, since that is the campaign running on its own.
15. **Folds** are one line with a down arrow that turns up when open. Long explanations, the What each button does of To check, and the activity log of a campaign live in folds.
16. **Numbers and time.** Up to 9,999 in full, then 12K and 1.2M in a list. A tile is its label, then one number under it in 22. Times read "Nov 4, 6:33 AM" in the owner's time zone, never 06:33 or UTC. Ages read min, h and d ("3 h ago"), deadlines the same ("6 d left"), with the exact time on hover. Small bars are grey with the newest in ink, and are left out while there is only one.
    - **A thing's page** has one fact line under its name. Its other facts go in a card of label and value lines.
    - **Moves.** A row's one usual move is a button. Its rarer moves sit behind that row's "···", each still asking first when it did before.
    - **Needs you** lines say the thing first, in 8 words at most, with the deadline or detail as a grey line under it and no parentheses.
17. **Empty.** Nothing is said in one grey line of six words at most, with no card around it.

## The shell

18. **Top bar.** The app's name at the left opens the switcher when `APP_SWITCHER` is set, and links home when it is not. Then the places as tabs: Campaigns, Leads, Activity, the chosen one in ink on a grey tint. At the right, "···" holds Setup, Settings and Sign out.
19. **The switcher** lists the apps from `APP_SWITCHER` in their order, each with its letter mark, its name and one line, the open one ticked in teal. Escape or a press outside closes it.
20. **Links to the other apps.** When an app's entry says where a campaign's video or guide lives there, the campaign's page head gets an outlined "Open in <app> ›" on a line of its own under the name and its buttons, left aligned, in the switcher's order, opening in the same tab, so the name keeps its width. Nothing else links out, and without those settings nothing shows.
