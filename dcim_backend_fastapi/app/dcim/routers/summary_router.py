from functools import lru_cache
from typing import Any, Dict, List

from fastapi import APIRouter, Depends
from sqlalchemy import func, case
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.helpers.auth_helper import get_current_user
from app.helpers.rbac_helper import AccessLevel, require_at_least_viewer
from app.helpers.summary_cache import (
    get_cached_location_summary,
    set_cached_location_summary,
)
from app.helpers.location_scope import get_allowed_location_ids


@lru_cache(maxsize=1)
def _get_entity_models():
    from app.models import entity_models as entity_models_module

    return entity_models_module


router = APIRouter(prefix="/api/dcim", tags=["DCIM Listings"])


@router.get(
    "/summary/locations",
    response_model=Dict[str, Any],
    summary="Enhanced summary per location with utilization and capacity metrics",
)
def get_location_summary(
    access_level: AccessLevel = Depends(require_at_least_viewer),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_user),
):
    """
    Returns an enhanced summary per location:

    - id: Location ID
    - name: Location name
    - build_image: Location build image (image path string)
    - total_devices: Number of devices in that location
    - active_devices: Number of active devices
    - inactive_devices: Number of inactive/offline devices
    - total_racks: Number of racks in that location
    - available_racks: Racks with available space
    - total_rack_units: Sum of all rack heights (U)
    - used_rack_units: Total U consumed
    - available_rack_units: Remaining capacity
    - utilization_percent: Overall space utilization
    - total_buildings: Number of buildings
    - total_datacenters: Number of datacenters
    - total_device_types: Number of DISTINCT device types used in that location
    """

    allowed_location_ids = get_allowed_location_ids(current_user, access_level)
    use_cache = allowed_location_ids is None

    cached = get_cached_location_summary() if use_cache else None
    if cached:
        return cached

    models = _get_entity_models()
    Location = models.Location
    Rack = models.Rack
    Device = models.Device
    Building = models.Building
    Datacenter = models.Datacenter

    # Device aggregation with status counts
    device_agg_query = (
        db.query(
            Device.location_id.label("location_id"),
            func.count(Device.id).label("device_count"),
            func.count(func.distinct(Device.devicetype_id)).label("device_type_count"),
            func.sum(
                case(
                    (func.lower(Device.status).in_(['active', 'online', 'running', 'enabled', 'up', 'connected']), 1),
                    else_=0
                )
            ).label("active_count"),
            func.sum(
                case(
                    (Device.rack_id != None, func.coalesce(Device.space_required, 1)),
                    else_=0
                )
            ).label("used_rack_space"),
        )
        .group_by(Device.location_id)
    )
    if allowed_location_ids is not None:
        device_agg_query = device_agg_query.filter(Device.location_id.in_(allowed_location_ids))
    device_agg_subq = device_agg_query.subquery()

    # Rack aggregation with capacity metrics
    rack_agg_query = (
        db.query(
            Rack.location_id.label("location_id"),
            func.count(Rack.id).label("rack_count"),
            func.sum(Rack.height).label("total_rack_units"),
            # Removed used_rack_units from here as we calculate it from devices now
            func.sum(
                case(
                    (Rack.space_available > 0, 1),
                    else_=0
                )
            ).label("available_rack_count"),
        )
        .group_by(Rack.location_id)
    )
    if allowed_location_ids is not None:
        rack_agg_query = rack_agg_query.filter(Rack.location_id.in_(allowed_location_ids))
    rack_agg_subq = rack_agg_query.subquery()

    # Building count per location
    building_agg_query = (
        db.query(
            Building.location_id.label("location_id"),
            func.count(Building.id).label("building_count"),
        )
        .group_by(Building.location_id)
    )
    if allowed_location_ids is not None:
        building_agg_query = building_agg_query.filter(Building.location_id.in_(allowed_location_ids))
    building_agg_subq = building_agg_query.subquery()

    # Datacenter count per location
    datacenter_agg_query = (
        db.query(
            Datacenter.location_id.label("location_id"),
            func.count(Datacenter.id).label("datacenter_count"),
        )
        .group_by(Datacenter.location_id)
    )
    if allowed_location_ids is not None:
        datacenter_agg_query = datacenter_agg_query.filter(Datacenter.location_id.in_(allowed_location_ids))
    datacenter_agg_subq = datacenter_agg_query.subquery()

    # Main query joining all aggregations
    rows_query = (
        db.query(
            Location,
            func.coalesce(device_agg_subq.c.device_count, 0).label("device_count"),
            func.coalesce(device_agg_subq.c.device_type_count, 0).label("device_type_count"),
            func.coalesce(device_agg_subq.c.active_count, 0).label("active_count"),
            func.coalesce(device_agg_subq.c.used_rack_space, 0).label("used_rack_units"),
            func.coalesce(rack_agg_subq.c.rack_count, 0).label("rack_count"),
            func.coalesce(rack_agg_subq.c.total_rack_units, 0).label("total_rack_units"),
            func.coalesce(rack_agg_subq.c.available_rack_count, 0).label("available_rack_count"),
            func.coalesce(building_agg_subq.c.building_count, 0).label("building_count"),
            func.coalesce(datacenter_agg_subq.c.datacenter_count, 0).label("datacenter_count"),
        )

        .outerjoin(device_agg_subq, Location.id == device_agg_subq.c.location_id)
        .outerjoin(rack_agg_subq, Location.id == rack_agg_subq.c.location_id)
        .outerjoin(building_agg_subq, Location.id == building_agg_subq.c.location_id)
        .outerjoin(datacenter_agg_subq, Location.id == datacenter_agg_subq.c.location_id)
        .order_by(Location.id.asc())
    )
    if allowed_location_ids is not None:
        rows_query = rows_query.filter(Location.id.in_(allowed_location_ids))
    rows = rows_query.all()

    results: List[Dict[str, Any]] = []
    for (location, device_count, device_type_count, active_count, used_rack_units, 
         rack_count, total_rack_units, available_rack_count, building_count, datacenter_count) in rows:
        
        total_devices = int(device_count or 0)
        active_devices = int(active_count or 0)
        inactive_devices = total_devices - active_devices
        
        total_units = int(total_rack_units or 0)
        used_units = int(used_rack_units or 0)
        available_units = max(0, total_units - used_units)
        
        # Calculate utilization percentage
        utilization_percent = round((used_units / total_units * 100), 1) if total_units > 0 else 0
        
        results.append(
            {
                "id": location.id,
                "name": location.name,
                "build_image": location.build_image,
                "total_devices": total_devices,
                "active_devices": active_devices,
                "inactive_devices": inactive_devices,
                "total_racks": int(rack_count or 0),
                "available_racks": int(available_rack_count or 0),
                "total_rack_units": total_units,
                "used_rack_units": used_units,
                "available_rack_units": available_units,
                "utilization_percent": utilization_percent,
                "total_buildings": int(building_count or 0),
                "total_datacenters": int(datacenter_count or 0),
                "total_device_types": int(device_type_count or 0),
            }
        )

    payload = {
        "total_locations": len(results),
        "results": results,
    }
    if use_cache:
        set_cached_location_summary(payload)
    return payload
