# Settings slot separator fixtures

These three opt-in client plugins contribute real rows to the flat `settings.general.item` General column. The [browser regression](../../settings-group-dividers.e2e.ts) loads them through the real Loader; shipped profiles do not include them.

| Plugin | Destination |
|---|---|
| [Legacy](fixture-settings-slots-legacy/client.js) | `settings.general.item` with a trailing null registration |
| [Grouped](fixture-settings-slots-grouped/client.js) | `settings.general.item` with a leading null registration and no trailing null |
| [Custom](fixture-settings-slots-custom/client.js) | One `settings.general.item` registration that declares and renders its own child list `settings.general.repro.items` |

Each list includes an unbordered single row, a null registration, a Fragment with its own internal line between two rows, and a row with its own bottom border. Selecting the final row’s checkbox makes that registration return `null`. Checkboxes hold local React state only and never write product settings. Contributions and locale dictionaries follow the plugin effect lifetime.

The fixtures preserve the production General stylesheet. Rows own their own separators; the General section only strips the trailing separator of the last flat item. They expose the difference between DOM parentage and `display: contents`; see the [list item root documentation](../../../../../docs/subsystems/slots.md#list-item-roots).
