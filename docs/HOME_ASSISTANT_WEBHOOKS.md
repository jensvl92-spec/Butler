# Home Assistant Event-Driven Webhooks (`ha-event-webhook`)

Met `ha-event-webhook` pusht Home Assistant kritieke gebeurtenissen **binnen <1 seconde** naar Butler (zonder polling), authenticeert elke verbinding met een eigen 256-bit `webhook_secret` (`ha_connections.webhook_secret`), voorkomt herhaalde meldingen met een 10-minuten cooldown (behalve bij urgente beveiligings-/lekkagemeldingen), en verstuurt direct een high-priority FCM pushmelding + eventuele proactieve suggestiekaart.

## 1. Voeg `rest_command` toe aan je Home Assistant `configuration.yaml`

```yaml
rest_command:
  butler_event:
    url: "https://<JOUW_SUPABASE_REF>.supabase.co/functions/v1/ha-event-webhook"
    method: POST
    headers:
      Content-Type: "application/json"
      x-butler-webhook-secret: !secret butler_webhook_secret
    payload: >
      {
        "event_type": "{{ event_type }}",
        "entity_id": "{{ entity_id | default('') }}",
        "friendly_name": "{{ friendly_name | default('') }}",
        "old_state": "{{ old_state | default('') }}",
        "new_state": "{{ new_state | default('') }}",
        "title": "{{ title | default('') }}",
        "message": "{{ message | default('') }}",
        "priority": "{{ priority | default('normal') }}"
      }
```

Voeg `butler_webhook_secret: "<waarde uit ha_connections.webhook_secret>"` toe aan je Home Assistant `secrets.yaml`.

## 2. Voorbeeldautomatiseringen (`automations.yaml`)

### Wasmachine klaar (`appliance_done`)
```yaml
alias: "Butler: Wasmachine klaar"
trigger:
  - platform: state
    entity_id: sensor.wasmachine_status
    to: "finished"
action:
  - service: rest_command.butler_event
    data:
      event_type: "appliance_done"
      entity_id: "sensor.wasmachine_status"
      friendly_name: "Wasmachine"
      new_state: "finished"
```

### Dynamisch energietarief zakt onder drempel (`energy_price_low`)
```yaml
alias: "Butler: Goedkoop energietarief"
trigger:
  - platform: numeric_state
    entity_id: sensor.electricity_price
    below: 0.08
action:
  - service: rest_command.butler_event
    data:
      event_type: "energy_price_low"
      entity_id: "sensor.electricity_price"
      new_state: "{{ states('sensor.electricity_price') }} €/kWh"
```

### Waterlek / rook / inbraak (`water_leak` / `security_alert`, omzeilt cooldown!)
```yaml
alias: "Butler: Urgent waterlek"
trigger:
  - platform: state
    entity_id: binary_sensor.waterlek_kelder
    to: "on"
action:
  - service: rest_command.butler_event
    data:
      event_type: "water_leak"
      entity_id: "binary_sensor.waterlek_kelder"
      friendly_name: "Kelder watermelder"
      priority: "critical"
```
